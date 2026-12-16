import { Router, type IRouter } from "express";
import multer from "multer";
import { z } from "zod";
import { db, jobExpensesTable, workersTable, jobsTable, leadsTable } from "@workspace/db";
import { eq, desc, and, sql } from "drizzle-orm";
import {
  uploadFileToJobFolder,
  deleteFileFromDrive,
  uploadFileToDrive,
  getRccRootFolderId,
} from "../lib/googleDrive";
import { findDuplicateExpense, findDuplicateExpenseCandidates } from "../lib/dedup";
import {
  buildStaleRowConflict,
  bumpRowUpdatedAtIfFresh,
  parseExpectedUpdatedAt,
} from "../lib/rowConcurrency";
import { expectedUpdatedAtZ } from "@workspace/api-zod";
import { validateBody } from "../lib/validateBody";
import { paramString } from "../lib/requireString";
import { computeClockedLabor } from "../lib/jobLabor";

const router: IRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

const ALLOWED_RECEIPT_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf"]);

// Schema for the multipart `POST /jobs/:jobId/expenses` body. The request
// arrives as either JSON or form-data; either way the file rides on
// `req.file`, while every other field is a string in the form-data case.
// `coerce` lets numeric fields parse from the multipart string form, and
// `nullish` allows JSON callers to send explicit nulls.
const CreateJobExpenseBodyWire = z.object({
  expectedUpdatedAt: expectedUpdatedAtZ,
  category: z.enum(["materials", "labor", "overhead", "profit", "tax"]),
  description: z.string().min(1, "description is required"),
  amount: z.coerce.number().refine((n) => Number.isFinite(n), {
    message: "amount must be a finite number",
  }),
  date: z.string().min(1, "date is required"),
  notes: z.string().nullish(),
  workerId: z
    .union([z.coerce.number(), z.literal(""), z.null()])
    .nullish()
    .transform((v) => (v === "" || v === null || v === undefined ? null : Number(v))),
  receiptObjectPath: z.string().nullish(),
  receiptDriveFileId: z.string().nullish(),
});

// Reusable for the worker-portal copy of this route.
export { CreateJobExpenseBodyWire };

const STALE_EXPENSE_MESSAGE =
  "These expenses were modified by someone else. Reload to see the latest changes.";

function buildStaleJobExpenseConflict(jobId: number, companyId: number) {
  return buildStaleRowConflict(jobsTable, jobId, companyId, STALE_EXPENSE_MESSAGE);
}

async function getRccNumberForJob(jobId: number): Promise<{ rccNumber: string | null; title: string }> {
  const [job] = await db
    .select({ title: jobsTable.title, clientId: jobsTable.clientId })
    .from(jobsTable)
    .where(eq(jobsTable.id, jobId));
  if (!job) return { rccNumber: null, title: `Job-${jobId}` };
  const [lead] = await db
    .select({ rccNumber: leadsTable.rccNumber })
    .from(leadsTable)
    .where(and(eq(leadsTable.convertedToClientId, job.clientId), eq(leadsTable.stage, "scheduled")));
  return { rccNumber: lead?.rccNumber ?? null, title: job.title };
}

router.get("/jobs/:jobId/expenses", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    const [job] = await db
      .select({ updatedAt: jobsTable.updatedAt })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)));
    if (!job) { res.status(404).json({ error: "Job not found" }); return; }

    const expenses = await db
      .select({
        id: jobExpensesTable.id,
        jobId: jobExpensesTable.jobId,
        workerId: jobExpensesTable.workerId,
        workerName: workersTable.name,
        category: jobExpensesTable.category,
        description: jobExpensesTable.description,
        amount: jobExpensesTable.amount,
        receiptObjectPath: jobExpensesTable.receiptObjectPath,
        receiptDriveFileId: jobExpensesTable.receiptDriveFileId,
        date: jobExpensesTable.date,
        notes: jobExpensesTable.notes,
        createdAt: jobExpensesTable.createdAt,
      })
      .from(jobExpensesTable)
      .leftJoin(workersTable, eq(jobExpensesTable.workerId, workersTable.id))
      .where(and(eq(jobExpensesTable.jobId, jobId), eq(jobExpensesTable.companyId, companyId)))
      .orderBy(desc(jobExpensesTable.date));
    res.json({ expenses, updatedAt: job.updatedAt.toISOString() });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch expenses" });
  }
});

// Clocked-hours labor for one job: total time-clock hours and estimated
// dollar cost, broken down per worker. Estimated = hours × the worker's
// hourly rate (with the weekly overtime premium prorated in); 1099 workers
// without a rate show hours only. This is an informational job-costing view
// — actual paid labor lives in payroll_runs — so it is NEVER added to the
// job's expense total.
router.get("/jobs/:jobId/labor", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)));
    if (!job) { res.status(404).json({ error: "Job not found" }); return; }

    const summary = await computeClockedLabor(companyId, jobId);
    res.json(summary);
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch job labor" });
  }
});

// Atomic create: accepts the form fields and an optional receipt file in a
// single multipart/form-data request (or plain JSON when no file is being
// attached). The previous two-step staging flow uploaded the receipt to Drive
// before the user clicked "Save" and was leaking orphan files when the user
// closed the dialog, navigated away, or hit a network error before submitting.
// By holding the file on the client until submit, we eliminate the staged
// upload entirely — there is no abandonable intermediate state.
router.post("/jobs/:jobId/expenses", upload.single("file"), async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);

    const parsed = validateBody(req, res, CreateJobExpenseBodyWire);
    if (!parsed) return;
    const {
      expectedUpdatedAt: expectedDate,
      category,
      description,
      amount,
      date,
      notes,
      workerId,
      receiptObjectPath: receiptObjectPathParsed,
      receiptDriveFileId,
    } = parsed;

    const file = req.file;
    if (file && !ALLOWED_RECEIPT_TYPES.has(file.mimetype)) {
      return void res.status(415).json({ error: "Only images and PDFs are allowed for receipts" });
    }

    // Legacy JSON callers can pass a pre-existing receiptDriveFileId (the
    // file is already in Drive). Multipart callers send the file directly and
    // we upload it ourselves further down. Treat both the same for cleanup.
    const callerDriveFileId = receiptDriveFileId && receiptDriveFileId.length > 0
      ? receiptDriveFileId
      : null;
    async function cleanupCallerDrive() {
      if (!callerDriveFileId) return;
      try { await deleteFileFromDrive(callerDriveFileId); } catch (cleanupErr) {
        console.warn("Failed to clean up orphaned receipt upload after conflict:", cleanupErr);
      }
    }

    // Pre-flight: confirm the row is at the expected version BEFORE doing any
    // Drive work. This keeps the cheap stale-write path from ever uploading
    // a new file. JSON callers may have already uploaded their own file
    // before calling us; clean that up to honour the existing 409 contract.
    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expectedDate}`,
      ));
    if (!job) {
      await cleanupCallerDrive();
      const stale = await buildStaleJobExpenseConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const receiptObjectPath = receiptObjectPathParsed && receiptObjectPathParsed.length > 0
      ? receiptObjectPathParsed
      : null;

    if (file && callerDriveFileId) {
      res.status(400).json({ error: "Provide either a file upload or receiptDriveFileId, not both" });
      return;
    }

    // Duplicate-receipt guard: bail out BEFORE doing any Drive work when the
    // (company, date, amount, materials) tuple already matches an existing
    // expense row. Running this check before the Drive upload means a
    // duplicate multipart submit never leaves a file behind, and for legacy
    // JSON callers that have already pre-uploaded their own driveFileId we
    // clean it up here so they don't leak either.
    const duplicateExpenseId = await findDuplicateExpense(
      companyId,
      jobId,
      date,
      amount,
      category,
      description,
    );
    if (duplicateExpenseId !== null) {
      await cleanupCallerDrive();
      return void res.status(200).json({
        skipped: "duplicate",
        duplicateExpenseId,
        date,
        amount: amount.toFixed(2),
        // No insert happened, so the job's updatedAt didn't move — echo
        // the client's expected token back so its optimistic-concurrency
        // state stays in sync without an extra round-trip.
        updatedAt: expectedDate.toISOString(),
        message: `This receipt looks like a duplicate of an existing expense from ${date} for $${amount.toFixed(2)} — skipped.`,
      });
    }

    // Upload to Drive only after the pre-flight succeeded. If a later step
    // (the conditional UPDATE below) fails, we still own the Drive file and
    // are responsible for deleting it.
    let uploadedDriveFileId: string | null = null;
    if (file) {
      const { rccNumber, title } = await getRccNumberForJob(jobId);
      const driveFileName = `receipt_${Date.now()}.${file.originalname.split(".").pop() || "jpg"}`;
      const uploaded = await uploadFileToJobFolder(companyId, rccNumber, title, file.buffer, driveFileName, file.mimetype);
      uploadedDriveFileId = uploaded.driveFileId;
    }
    const effectiveDriveFileId = uploadedDriveFileId ?? callerDriveFileId;

    async function cleanupDriveOnFailure() {
      if (!effectiveDriveFileId) return;
      try { await deleteFileFromDrive(effectiveDriveFileId); } catch (cleanupErr) {
        console.warn("Failed to clean up orphaned receipt upload after conflict:", cleanupErr);
      }
    }

    const newUpdatedAt = await bumpRowUpdatedAtIfFresh(jobsTable, jobId, companyId, expectedDate);
    if (!newUpdatedAt) {
      await cleanupDriveOnFailure();
      const stale = await buildStaleJobExpenseConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    try {
      const [expense] = await db
        .insert(jobExpensesTable)
        .values({
          jobId,
          companyId,
          workerId: workerId !== null && Number.isFinite(workerId) ? workerId : null,
          category,
          description,
          amount: String(amount),
          receiptObjectPath,
          receiptDriveFileId: effectiveDriveFileId,
          date,
          notes: notes ?? null,
        })
        .returning();
      res.status(201).json({ ...expense, updatedAt: newUpdatedAt.toISOString() });
    } catch (insertErr) {
      // The conditional bump already moved the job's updatedAt forward, so
      // there is no DB rollback we can perform — but we can still avoid
      // leaving the Drive file dangling without an expense row to anchor it.
      await cleanupDriveOnFailure();
      throw insertErr;
    }
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to create expense" });
  }
});

router.delete("/jobs/:jobId/expenses/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    const id = parseInt(paramString(req.params.id, "id"), 10);

    // Accept expectedUpdatedAt from query string (DELETE bodies are
    // awkward) or body for clients that send it that way.
    const expectedRaw =
      (req.query?.expectedUpdatedAt as unknown) ??
      (req.body as Record<string, unknown> | undefined)?.expectedUpdatedAt;
    const expected = parseExpectedUpdatedAt(expectedRaw);
    if (!expected.ok) return void res.status(expected.status).json({ error: expected.error });

    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expected.date}`,
      ));
    if (!job) {
      const stale = await buildStaleJobExpenseConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const [existing] = await db
      .select({ id: jobExpensesTable.id })
      .from(jobExpensesTable)
      .where(and(eq(jobExpensesTable.id, id), eq(jobExpensesTable.companyId, companyId), eq(jobExpensesTable.jobId, jobId)));
    if (!existing) { res.status(404).json({ error: "Expense not found" }); return; }

    const newUpdatedAt = await bumpRowUpdatedAtIfFresh(jobsTable, jobId, companyId, expected.date);
    if (!newUpdatedAt) {
      const stale = await buildStaleJobExpenseConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    await db.delete(jobExpensesTable).where(and(eq(jobExpensesTable.id, id), eq(jobExpensesTable.companyId, companyId)));
    res.json({ success: true, updatedAt: newUpdatedAt.toISOString() });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete expense" });
  }
});

// ---------------------------------------------------------------------------
// General (company-overhead) expenses — no job attached.
//
// These are `job_expenses` rows with `job_id` NULL. They power two flows:
//   1. Filing a receipt as "General" overhead instead of against a job.
//   2. Bank-statement imports (below), which add every not-yet-recorded
//      transaction as a general overhead expense.
// Because there is no job row to version, these routes skip the optimistic
// -concurrency dance the per-job routes use.
// ---------------------------------------------------------------------------

const CreateGeneralExpenseBodyWire = z.object({
  category: z.enum(["materials", "labor", "overhead", "profit", "tax"]),
  description: z.string().min(1, "description is required"),
  amount: z.coerce.number().refine((n) => Number.isFinite(n), {
    message: "amount must be a finite number",
  }),
  date: z.string().min(1, "date is required"),
  notes: z.string().nullish(),
});

router.post("/expenses/general", upload.single("file"), async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const parsed = validateBody(req, res, CreateGeneralExpenseBodyWire);
    if (!parsed) return;
    const { category, description, amount, date, notes } = parsed;

    const file = req.file;
    if (file && !ALLOWED_RECEIPT_TYPES.has(file.mimetype)) {
      return void res.status(415).json({ error: "Only images and PDFs are allowed for receipts" });
    }

    // Exact duplicate guard (same as the per-job create). Bail before any
    // Drive upload so a duplicate submit never leaves a file behind.
    const duplicateExpenseId = await findDuplicateExpense(
      companyId,
      0,
      date,
      amount,
      category,
      description,
    );
    if (duplicateExpenseId !== null) {
      return void res.status(200).json({
        skipped: "duplicate",
        duplicateExpenseId,
        date,
        amount: amount.toFixed(2),
        message: `This looks like a duplicate of an existing expense from ${date} for $${amount.toFixed(2)} — skipped.`,
      });
    }

    // General expenses have no job folder — park any receipt in the RCC root.
    let uploadedDriveFileId: string | null = null;
    if (file) {
      const rootFolderId = await getRccRootFolderId(companyId);
      const driveFileName = `general_receipt_${Date.now()}.${file.originalname.split(".").pop() || "jpg"}`;
      const uploaded = await uploadFileToDrive(file.buffer, driveFileName, file.mimetype, rootFolderId);
      uploadedDriveFileId = uploaded.driveFileId;
    }

    try {
      const [expense] = await db
        .insert(jobExpensesTable)
        .values({
          jobId: null,
          companyId,
          workerId: null,
          category,
          description,
          amount: String(amount),
          receiptDriveFileId: uploadedDriveFileId,
          date,
          notes: notes ?? null,
        })
        .returning();
      res.status(201).json(expense);
    } catch (insertErr) {
      if (uploadedDriveFileId) {
        try { await deleteFileFromDrive(uploadedDriveFileId); } catch (cleanupErr) {
          console.warn("Failed to clean up orphaned general receipt upload:", cleanupErr);
        }
      }
      throw insertErr;
    }
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to create general expense" });
  }
});

// Import parsed bank-statement transactions as general overhead expenses.
// Each transaction is cross-referenced against existing expenses; likely
// duplicates are SILENTLY skipped and only the not-yet-recorded ones are
// inserted. Returns a summary count plus the rows that were added.
const ImportBankStatementBody = z.object({
  transactions: z.array(z.object({
    date: z.string().min(1),
    description: z.string().min(1),
    amount: z.coerce.number(),
    category: z.enum(["materials", "labor", "overhead"]).optional(),
  })).max(1000),
});

// A candidate at or above this fuzzy score is treated as "already recorded"
// and skipped. High enough to avoid false skips, low enough to catch the
// same purchase entered slightly differently (vendor text / off-by-a-day).
const IMPORT_DUPLICATE_SCORE_THRESHOLD = 0.75;

router.post("/expenses/import-bank-statement", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const parsed = validateBody(req, res, ImportBankStatementBody);
    if (!parsed) return;
    const { transactions } = parsed;

    let addedCount = 0;
    let skippedCount = 0;
    const added: Array<{ id: number; date: string; amount: string; category: string; description: string }> = [];

    await db.transaction(async (tx) => {
      for (const t of transactions) {
        const amount = Math.abs(Number(t.amount));
        if (!Number.isFinite(amount) || amount <= 0) { skippedCount++; continue; }
        // Bank-statement imports are always filed as GENERAL company overhead
        // (no job). The AI's per-transaction category is ignored for the
        // persisted row — everything imported this way is overhead.
        const category = "overhead";
        const description = t.description.trim();
        const date = t.date.trim();

        // Cross-reference against existing expenses (exact + fuzzy). Any
        // strong match means this transaction is already recorded — skip it.
        const candidates = await findDuplicateExpenseCandidates(
          companyId,
          amount,
          date,
          category,
          description,
          undefined,
          tx,
        );
        const isDuplicate = candidates.some((c) => c.score >= IMPORT_DUPLICATE_SCORE_THRESHOLD);
        if (isDuplicate) { skippedCount++; continue; }

        const [expense] = await tx
          .insert(jobExpensesTable)
          .values({
            jobId: null,
            companyId,
            workerId: null,
            category,
            description,
            amount: String(amount),
            date,
            notes: "Imported from bank statement",
          })
          .returning({
            id: jobExpensesTable.id,
            date: jobExpensesTable.date,
            amount: jobExpensesTable.amount,
            category: jobExpensesTable.category,
            description: jobExpensesTable.description,
          });
        added.push(expense);
        addedCount++;
      }
    });

    res.json({ addedCount, skippedCount, added });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to import bank statement" });
  }
});

export default router;
