import { Router, type IRouter } from "express";
import multer from "multer";
import { z } from "zod";
import { db, jobDocumentsTable, jobExpensesTable, jobsTable, jobPhotosTable, leadsTable, clientsTable, estimatesTable, workersTable } from "@workspace/db";
import { isNotNull } from "drizzle-orm";
import { eq, and, desc, sql } from "drizzle-orm";
import { getJobFolderId, uploadFileToJobFolder, deleteFileFromDrive } from "../lib/googleDrive";
import {
  parseExpectedUpdatedAt,
  buildStaleRowConflict,
  bumpRowUpdatedAtIfFresh,
} from "../lib/rowConcurrency";
import { expectedUpdatedAtZ } from "@workspace/api-zod";
import { validateBody } from "../lib/validateBody";
import { paramString } from "../lib/requireString";
import { suggestedWorkerPayout, resolveWorkerPayout } from "@workspace/payout";
import { getCompanySubPayoutPercent } from "../lib/payout";
import { fetchJobFolderCore } from "../lib/jobFolder";
import { generateWorkOrderPdf } from "../lib/workOrderPdf";

// Multipart upload of an arbitrary job document. Non-file fields are all
// strings on the wire; we accept them loosely and apply the legacy
// allow-list logic below to derive a safe category.
const UploadJobDocumentBody = z.object({
  expectedUpdatedAt: expectedUpdatedAtZ,
  category: z.string().nullish(),
  notes: z.string().nullish(),
  fileName: z.string().nullish(),
});

// JSON-only "save document metadata" — file already lives in object storage
// or Drive at this point. The same `objectPath OR driveFileId` requirement
// from the legacy handler is encoded as a refinement.
const CreateJobDocumentBody = z
  .object({
    expectedUpdatedAt: expectedUpdatedAtZ,
    objectPath: z.string().nullish(),
    driveFileId: z.string().nullish(),
    fileName: z.string().min(1, "fileName is required"),
    fileType: z.string().nullish(),
    category: z.string().nullish(),
    notes: z.string().nullish(),
  })
  .refine(
    (v) => Boolean(v.objectPath) || Boolean(v.driveFileId),
    { message: "objectPath or driveFileId is required" },
  );

// Receipt-import combines a document upload with an expense row creation.
// Numeric fields are coerced from multipart strings and validated with the
// same numeric/date rules the legacy handler enforced.
const ReceiptImportBody = z.object({
  expectedUpdatedAt: expectedUpdatedAtZ,
  fileName: z.string().nullish(),
  vendor: z.string().nullish(),
  amount: z.coerce
    .number()
    .refine((n) => Number.isFinite(n), { message: "Valid amount is required" })
    .refine((n) => n >= 0 && n <= 9_999_999_999, {
      message: "Amount must be between 0 and 9,999,999,999",
    }),
  date: z
    .string()
    .nullish()
    .transform((v) => v ?? new Date().toISOString().slice(0, 10))
    .refine((v) => /^\d{4}-\d{2}-\d{2}$/.test(v), {
      message: "Date must be in YYYY-MM-DD format",
    }),
  expenseCategory: z.string().nullish(),
  tax: z
    .union([z.coerce.number(), z.literal(""), z.null()])
    .nullish()
    .transform((v) =>
      v === "" || v === null || v === undefined ? null : Number(v),
    )
    .refine((v) => v === null || (v >= 0 && v <= 9_999_999_999), {
      message: "Tax must be a positive number",
    }),
  notes: z.string().nullish(),
});

const STALE_DOC_MESSAGE =
  "These documents were modified by someone else. Reload to see the latest changes.";

function buildStaleJobDocConflict(jobId: number, companyId: number) {
  return buildStaleRowConflict(jobsTable, jobId, companyId, STALE_DOC_MESSAGE);
}

const router: IRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const ALLOWED_DOC_TYPES = new Set([
  "image/jpeg", "image/png", "image/gif", "image/webp", "image/heic",
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain",
  "text/csv",
]);

const DOC_CATEGORIES = ["permit", "signed-quote", "survey", "plat-of-survey", "drawing", "receipt", "contract", "spec-sheet", "sub-invoice", "general"];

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

// Aggregate "Job Folder" payload: job header + lead + docs + photos + sub.
router.get("/jobs/:jobId/folder", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    if (isNaN(jobId)) { res.status(400).json({ error: "Invalid jobId" }); return; }

    // Shared assembly (job → lead → estimate → permit source → docs →
    // photos) lives in lib/jobFolder so the worker-portal folder route can
    // reuse the exact same data pipeline and apply its own redaction.
    const core = await fetchJobFolderCore(companyId, jobId);
    if (!core) { res.status(404).json({ error: "Job not found" }); return; }
    const { job, lead, permitNeeded, docs, photos } = core;

    // Contractor payout: an explicit admin-set lead payout wins; otherwise
    // the suggested 61% of estimated value — see the shared
    // `@workspace/payout` lib for the canonical rate and rounding.
    const subPayoutBase = lead?.estimatedValue != null ? Number(lead.estimatedValue) : null;
    const storedPayout = lead?.payout != null && Number.isFinite(Number(lead.payout))
      ? Math.round(Number(lead.payout) * 100) / 100
      : null;
    const subPayoutPercent = await getCompanySubPayoutPercent(companyId);
    const subPayout = resolveWorkerPayout(lead?.payout ?? null, lead?.estimatedValue ?? null, subPayoutPercent);

    // Pre-warm Drive folder so first upload doesn't pay create-folder cost.
    getJobFolderId(companyId, lead?.rccNumber ?? null, job.title).catch(() => {});

    res.json({
      job: {
        id: job.id,
        title: job.title,
        clientId: job.clientId,
        clientName: job.clientFirstName || job.clientLastName
          ? `${job.clientFirstName ?? ""} ${job.clientLastName ?? ""}`.trim()
          : null,
        clientEmail: job.clientEmail,
        clientPhone: job.clientPhone,
        jobType: job.jobType,
        status: job.status,
        description: job.description,
        address: job.address,
        city: job.city,
        state: job.state,
        squareFootage: job.squareFootage != null ? Number(job.squareFootage) : null,
        concreteDepth: job.concreteDepth != null ? Number(job.concreteDepth) : null,
        concreteMix: job.concreteMix,
        estimatedYards: job.estimatedYards != null ? Number(job.estimatedYards) : null,
        totalValue: job.totalValue != null ? Number(job.totalValue) : null,
        phase: job.phase,
        startDate: job.startDate,
        endDate: job.endDate,
        permitNeeded,
        permitCompletedAt: job.permitCompletedAt instanceof Date
          ? job.permitCompletedAt.toISOString()
          : job.permitCompletedAt,
        createdAt: job.createdAt instanceof Date ? job.createdAt.toISOString() : job.createdAt,
        updatedAt: job.updatedAt.toISOString(),
      },
      lead: lead ? {
        id: lead.id,
        rccNumber: lead.rccNumber,
        company: lead.company,
        address: lead.address,
        phone: lead.phone,
        email: lead.email,
        estimatedValue: subPayoutBase,
        projectedStartDate: lead.projectedStartDate,
        assignedWorkerId: lead.assignedWorkerId,
      } : null,
      estimateId: core.estimateId,
      documents: docs,
      photos,
      sub: { payoutBase: subPayoutBase, payout: subPayout, storedPayout, payoutPercent: subPayoutPercent },
      updatedAt: job.updatedAt.toISOString(),
    });
  } catch (err) {
    console.error("Job folder error:", err);
    res.status(500).json({ error: "Failed to fetch job folder" });
  }
});

// GET /jobs/:jobId/work-order.pdf — downloadable one-page Work Order for a
// job: scope of work (from the source signed quote), subcontractor payout
// (explicit lead payout, else the suggested 61% of estimated value), job
// address, scheduled date, and RCC company info. Streamed with an
// attachment disposition; the frontend fetches it in-context via
// openServerDoc so auth-gated downloads never drop the session.
router.get("/jobs/:jobId/work-order.pdf", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    if (isNaN(jobId)) { res.status(400).json({ error: "Invalid jobId" }); return; }

    const [job] = await db
      .select({
        id: jobsTable.id,
        title: jobsTable.title,
        clientId: jobsTable.clientId,
        address: jobsTable.address,
        city: jobsTable.city,
        state: jobsTable.state,
        startDate: jobsTable.startDate,
        clientFirstName: clientsTable.firstName,
        clientLastName: clientsTable.lastName,
      })
      .from(jobsTable)
      .leftJoin(
        clientsTable,
        and(eq(jobsTable.clientId, clientsTable.id), eq(clientsTable.companyId, companyId)),
      )
      .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)));
    if (!job) { res.status(404).json({ error: "Job not found" }); return; }

    // Source lead: same by-client match the job folder uses.
    const [lead] = await db
      .select({
        rccNumber: leadsTable.rccNumber,
        address: leadsTable.address,
        estimatedValue: leadsTable.estimatedValue,
        payout: leadsTable.payout,
        assignedWorkerId: leadsTable.assignedWorkerId,
      })
      .from(leadsTable)
      .where(and(
        eq(leadsTable.companyId, companyId),
        eq(leadsTable.convertedToClientId, job.clientId),
        isNotNull(leadsTable.convertedToClientId),
      ))
      .orderBy(desc(leadsTable.updatedAt), desc(leadsTable.id))
      .limit(1);

    // Scope of work from the lead's own quote (estimateNumber = rccNumber),
    // the same join /permits/pending and the folder's permit lookup use, so
    // a client with several quotes gets the one this job came from.
    let scopeOfWork: string | null = null;
    if (lead?.rccNumber) {
      const [est] = await db
        .select({ notes: estimatesTable.notes })
        .from(estimatesTable)
        .where(and(
          eq(estimatesTable.companyId, companyId),
          eq(estimatesTable.estimateNumber, lead.rccNumber),
          eq(estimatesTable.clientId, job.clientId),
        ))
        .limit(1);
      if (est?.notes) {
        try {
          const parsed = JSON.parse(est.notes);
          if (parsed && typeof parsed.scopeOfWork === "string" && parsed.scopeOfWork.trim()) {
            scopeOfWork = parsed.scopeOfWork;
          }
        } catch {}
      }
    }

    let subcontractorName: string | null = null;
    if (lead?.assignedWorkerId != null) {
      const [worker] = await db
        .select({ name: workersTable.name })
        .from(workersTable)
        .where(and(eq(workersTable.id, lead.assignedWorkerId), eq(workersTable.companyId, companyId)));
      subcontractorName = worker?.name ?? null;
    }

    const subPayoutPercent = await getCompanySubPayoutPercent(companyId);
    const subPayout = resolveWorkerPayout(lead?.payout ?? null, lead?.estimatedValue ?? null, subPayoutPercent);

    const jobAddress = [job.address, job.city, job.state].filter(Boolean).join(", ")
      || lead?.address
      || null;

    const pdf = await generateWorkOrderPdf({
      companyId,
      rccNumber: lead?.rccNumber ?? null,
      jobTitle: job.title,
      clientName: job.clientFirstName || job.clientLastName
        ? `${job.clientFirstName ?? ""} ${job.clientLastName ?? ""}`.trim()
        : null,
      address: jobAddress,
      scheduledDate: job.startDate ?? null,
      scopeOfWork,
      subcontractorName,
      subPayout,
    });

    const safeTitle = job.title.replace(/[^a-zA-Z0-9 _-]+/g, "").trim().replace(/\s+/g, "-") || `job-${jobId}`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="sub-spec-sheet-${safeTitle}.pdf"`);
    res.send(pdf);
  } catch (err) {
    console.error("Work order PDF error:", err);
    res.status(500).json({ error: "Failed to generate work order PDF" });
  }
});

router.get("/jobs/:jobId/documents", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    if (isNaN(jobId)) { res.status(400).json({ error: "Invalid jobId" }); return; }
    const [job] = await db
      .select({ updatedAt: jobsTable.updatedAt })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)));
    if (!job) { res.status(404).json({ error: "Job not found" }); return; }

    const { rccNumber, title } = await getRccNumberForJob(jobId);
    getJobFolderId(companyId, rccNumber, title).catch(() => {});
    const docs = await db
      .select()
      .from(jobDocumentsTable)
      .where(and(eq(jobDocumentsTable.jobId, jobId), eq(jobDocumentsTable.companyId, companyId)))
      .orderBy(desc(jobDocumentsTable.createdAt));
    res.json({ documents: docs, updatedAt: job.updatedAt.toISOString() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch documents" });
  }
});

router.post("/jobs/:jobId/documents/upload", upload.single("file"), async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    if (isNaN(jobId)) { res.status(400).json({ error: "Invalid jobId" }); return; }

    const parsed = validateBody(req, res, UploadJobDocumentBody);
    if (!parsed) return;
    const expectedDate = parsed.expectedUpdatedAt;

    // Verify the row is at the expected version up-front so we can skip
    // Drive work if we already see a stale write.
    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expectedDate}`,
      ));
    if (!job) {
      const stale = await buildStaleJobDocConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const file = req.file;
    if (!file) { res.status(400).json({ error: "No file provided" }); return; }
    if (!ALLOWED_DOC_TYPES.has(file.mimetype)) {
      res.status(415).json({ error: "File type not supported" });
      return;
    }

    const category = DOC_CATEGORIES.includes(parsed.category ?? "") ? parsed.category! : "general";
    const notes = parsed.notes ? String(parsed.notes).slice(0, 500) : null;
    const fileName = (parsed.fileName || file.originalname).slice(0, 255);

    const { rccNumber, title } = await getRccNumberForJob(jobId);
    const { driveFileId } = await uploadFileToJobFolder(companyId, rccNumber, title, file.buffer, fileName, file.mimetype);

    const newUpdatedAt = await bumpRowUpdatedAtIfFresh(jobsTable, jobId, companyId, expectedDate);
    if (!newUpdatedAt) {
      // Lost the race after Drive upload — clean up the orphan file before
      // reporting the conflict so we don't leave dangling uploads.
      try { await deleteFileFromDrive(driveFileId); } catch (cleanupErr) {
        console.warn("Failed to clean up orphaned Drive upload after conflict:", cleanupErr);
      }
      const stale = await buildStaleJobDocConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const [doc] = await db
      .insert(jobDocumentsTable)
      .values({
        jobId,
        companyId,
        driveFileId,
        fileName,
        fileType: file.mimetype,
        category,
        notes,
      })
      .returning();
    res.status(201).json({ ...doc, updatedAt: newUpdatedAt.toISOString() });
  } catch (err) {
    console.error("Document upload error:", err);
    res.status(500).json({ error: "Failed to upload document" });
  }
});

router.post("/jobs/:jobId/documents", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    if (isNaN(jobId)) { res.status(400).json({ error: "Invalid jobId" }); return; }

    const parsed = validateBody(req, res, CreateJobDocumentBody);
    if (!parsed) return;
    const { objectPath, driveFileId, fileName, fileType, category, notes } = parsed;
    const expectedDate = parsed.expectedUpdatedAt;

    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expectedDate}`,
      ));
    if (!job) {
      const stale = await buildStaleJobDocConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const safeCategory = DOC_CATEGORIES.includes(category ?? "") ? category! : "general";

    const newUpdatedAt = await bumpRowUpdatedAtIfFresh(jobsTable, jobId, companyId, expectedDate);
    if (!newUpdatedAt) {
      const stale = await buildStaleJobDocConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const [doc] = await db
      .insert(jobDocumentsTable)
      .values({
        jobId,
        companyId,
        objectPath: objectPath ?? null,
        driveFileId: driveFileId ?? null,
        fileName: fileName.slice(0, 255),
        fileType: fileType ?? null,
        category: safeCategory,
        notes: notes ? String(notes).slice(0, 500) : null,
      })
      .returning();
    res.status(201).json({ ...doc, updatedAt: newUpdatedAt.toISOString() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to save document" });
  }
});

const ALLOWED_RECEIPT_TYPES = new Set([
  "image/jpeg", "image/png", "image/gif", "image/webp", "image/heic",
  "application/pdf",
]);

router.post("/jobs/:jobId/documents/receipt-import", upload.single("file"), async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    if (isNaN(jobId)) { res.status(400).json({ error: "Invalid jobId" }); return; }

    const parsed = validateBody(req, res, ReceiptImportBody);
    if (!parsed) return;
    const expectedDate = parsed.expectedUpdatedAt;
    const amount = parsed.amount;
    const date = parsed.date;
    const tax = parsed.tax;

    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expectedDate}`,
      ));
    if (!job) {
      const stale = await buildStaleJobDocConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const file = req.file;
    if (!file) { res.status(400).json({ error: "No file provided" }); return; }
    if (!ALLOWED_RECEIPT_TYPES.has(file.mimetype)) {
      res.status(415).json({ error: "Only images and PDFs are allowed for receipts" });
      return;
    }

    const fileName = (parsed.fileName || file.originalname).slice(0, 255);
    const vendor = parsed.vendor || "Unknown Vendor";
    const expenseCategory = parsed.expenseCategory || "materials";
    const notes = parsed.notes ? String(parsed.notes).slice(0, 500) : null;

    const validCategories = ["materials", "labor", "overhead", "profit", "tax"];
    const safeCategory = validCategories.includes(expenseCategory) ? expenseCategory : "materials";

    const { rccNumber, title } = await getRccNumberForJob(jobId);
    const { driveFileId } = await uploadFileToJobFolder(companyId, rccNumber, title, file.buffer, fileName, file.mimetype);

    const newUpdatedAt = await bumpRowUpdatedAtIfFresh(jobsTable, jobId, companyId, expectedDate);
    if (!newUpdatedAt) {
      try { await deleteFileFromDrive(driveFileId); } catch (cleanupErr) {
        console.warn("Failed to clean up orphaned Drive upload after conflict:", cleanupErr);
      }
      const stale = await buildStaleJobDocConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const expenseNotes = tax != null ? `Tax: $${tax.toFixed(2)}` : null;

    const result = await db.transaction(async (tx) => {
      const [doc] = await tx
        .insert(jobDocumentsTable)
        .values({
          jobId,
          companyId,
          driveFileId,
          fileName,
          fileType: file.mimetype,
          category: "receipt",
          notes,
        })
        .returning();

      const [expense] = await tx
        .insert(jobExpensesTable)
        .values({
          jobId,
          companyId,
          workerId: null,
          category: safeCategory,
          description: vendor,
          amount: String(amount),
          receiptObjectPath: null,
          receiptDriveFileId: driveFileId,
          date,
          notes: expenseNotes,
        })
        .returning();

      return { document: doc, expense };
    });

    res.status(201).json({ ...result, updatedAt: newUpdatedAt.toISOString() });
  } catch (err) {
    console.error("Receipt import error:", err);
    res.status(500).json({ error: "Failed to import receipt" });
  }
});

router.delete("/jobs/:jobId/documents/:docId", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    const docId = parseInt(paramString(req.params.docId, "docId"), 10);
    if (isNaN(jobId) || isNaN(docId)) { res.status(400).json({ error: "Invalid IDs" }); return; }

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
      const stale = await buildStaleJobDocConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const [doc] = await db
      .select({ driveFileId: jobDocumentsTable.driveFileId, category: jobDocumentsTable.category })
      .from(jobDocumentsTable)
      .where(and(eq(jobDocumentsTable.id, docId), eq(jobDocumentsTable.jobId, jobId), eq(jobDocumentsTable.companyId, companyId)));
    if (!doc) { res.status(404).json({ error: "Document not found" }); return; }

    // Two-way permit sync: the RTP checklist + dashboard auto-approve a permit
    // off `jobs.permitCompletedAt`, which POST /permit/complete only sets once a
    // permit-category document exists. So removing the last permit doc has to
    // walk that back, or the row keeps showing "approved" with nothing behind
    // it (a stale state). We count the *other* permit docs (id <> docId) so the
    // result reflects the about-to-happen delete without deleting first. The
    // manual `permitApprovedOverride` is left untouched — an explicit override
    // still wins over this auto value.
    let clearPermitCompletion = false;
    if (doc.category === "permit") {
      const [remaining] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(jobDocumentsTable)
        .where(and(
          eq(jobDocumentsTable.jobId, jobId),
          eq(jobDocumentsTable.companyId, companyId),
          eq(jobDocumentsTable.category, "permit"),
          sql`${jobDocumentsTable.id} <> ${docId}`,
        ));
      clearPermitCompletion = Number(remaining?.count ?? 0) === 0;
    }

    // Gate on the optimistic-concurrency token. When we're also clearing the
    // stale auto-approval we bump updatedAt + null out permitCompletedAt in the
    // same conditional UPDATE so it stays atomic with the freshness check;
    // otherwise the shared helper handles the plain bump.
    let newUpdatedAt: Date | null;
    if (clearPermitCompletion) {
      const bumped = new Date();
      const [updated] = await db
        .update(jobsTable)
        .set({ updatedAt: bumped, permitCompletedAt: null })
        .where(and(
          eq(jobsTable.id, jobId),
          eq(jobsTable.companyId, companyId),
          sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expected.date}`,
        ))
        .returning({ updatedAt: jobsTable.updatedAt });
      newUpdatedAt = (updated?.updatedAt as Date | undefined) ?? null;
    } else {
      newUpdatedAt = await bumpRowUpdatedAtIfFresh(jobsTable, jobId, companyId, expected.date);
    }
    if (!newUpdatedAt) {
      const stale = await buildStaleJobDocConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    if (doc.driveFileId) {
      try { await deleteFileFromDrive(doc.driveFileId); } catch (e) { console.error("Drive delete error:", e); }
    }
    await db.delete(jobDocumentsTable).where(
      and(eq(jobDocumentsTable.id, docId), eq(jobDocumentsTable.jobId, jobId), eq(jobDocumentsTable.companyId, companyId))
    );
    res.json({ success: true, updatedAt: newUpdatedAt.toISOString() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete document" });
  }
});

export default router;
