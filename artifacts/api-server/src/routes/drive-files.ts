import { Router, type IRouter } from "express";
import { Readable } from "stream";
import type { ReadableStream as WebReadableStream } from "stream/web";
import { db, jobPhotosTable, jobDocumentsTable, jobExpensesTable, jobsTable, workersTable, estimatesTable, signingTokensTable, leadAttachmentsTable, leadAssignmentsTable, leadsTable } from "@workspace/db";
import { eq, and, like, isNull } from "drizzle-orm";
import { downloadFileFromDrive, isDriveNotFoundError } from "../lib/googleDrive";
import { quoteContainsDriveFile } from "../lib/quotePhotos";
import { WORKER_HIDDEN_DOC_CATEGORIES } from "../lib/workerDocPolicy";

const router: IRouter = Router();

const DRIVE_FILE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

// PM/foreman worker tokens drive the admin-style folder views and keep
// company-wide file access; plain "member" workers are scoped strictly to
// their own assignments (see isJobFileForAssignedWorker).
const PM_ROLES = new Set(["project_manager", "foreman"]);

type Database = typeof db;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type DbOrTx = Database | Transaction;

// Returns true when the file is a lead_attachments row that the given worker
// is currently assigned to. Workers must NOT be able to fetch attachments of
// leads they aren't assigned to (or have been unassigned from).
async function isLeadAttachmentForAssignedWorker(
  tx: DbOrTx,
  fileId: string,
  workerId: number,
  companyId: number,
): Promise<boolean> {
  // Any worker (primary or co-assigned) who has a row in lead_assignments
  // for the lead is allowed to view the lead's attachments. The legacy
  // single-worker `leads.assigned_worker_id` join would have excluded
  // co-assigned crew members, so we filter through the join table now.
  const [row] = await tx
    .select({ id: leadAttachmentsTable.id })
    .from(leadAttachmentsTable)
    .innerJoin(
      leadAssignmentsTable,
      and(
        eq(leadAssignmentsTable.leadId, leadAttachmentsTable.leadId),
        eq(leadAssignmentsTable.companyId, leadAttachmentsTable.companyId),
        eq(leadAssignmentsTable.workerId, workerId),
      ),
    )
    .where(and(
      eq(leadAttachmentsTable.driveFileId, fileId),
      eq(leadAttachmentsTable.companyId, companyId),
    ))
    .limit(1);
  return !!row;
}

// Admin/session access: company-level check (admins can see any lead's
// attachments inside their company).
async function isLeadAttachmentForCompany(tx: DbOrTx, fileId: string, companyId: number): Promise<boolean> {
  const [row] = await tx
    .select({ id: leadAttachmentsTable.id })
    .from(leadAttachmentsTable)
    .where(and(
      eq(leadAttachmentsTable.driveFileId, fileId),
      eq(leadAttachmentsTable.companyId, companyId),
    ))
    .limit(1);
  return !!row;
}

// Tax forms (W-4 / W-9) are admin-only by product policy — the worker portal
// must never surface another worker's tax form. Callers split into the
// admin-only check below (used for session-authed admins) and the broader
// `isKnownDriveFileForCompany` (used by both admins and workers). Workers
// hit the broader check directly without consulting this one, which keeps
// tax forms out of reach.
async function isWorkerTaxFormForCompany(tx: DbOrTx, fileId: string, companyId: number): Promise<boolean> {
  const [row] = await tx
    .select({ id: workersTable.id })
    .from(workersTable)
    .where(and(
      eq(workersTable.taxFormDriveFileId, fileId),
      eq(workersTable.companyId, companyId),
    ))
    .limit(1);
  return !!row;
}

// Worker-token branch: workers may fetch their OWN tax form (W-4/W-9) so
// they can review/replace it from the worker portal, but never anyone
// else's. This narrows the admin-only `isWorkerTaxFormForCompany` check
// down to a single worker id.
async function isOwnWorkerTaxForm(
  tx: DbOrTx,
  fileId: string,
  workerId: number,
  companyId: number,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: workersTable.id })
    .from(workersTable)
    .where(and(
      eq(workersTable.id, workerId),
      eq(workersTable.taxFormDriveFileId, fileId),
      eq(workersTable.companyId, companyId),
    ))
    .limit(1);
  return !!row;
}

async function isKnownDriveFileForCompany(tx: DbOrTx, fileId: string, companyId: number): Promise<boolean> {
  const [photo] = await tx
    .select({ id: jobPhotosTable.id })
    .from(jobPhotosTable)
    .where(and(eq(jobPhotosTable.driveFileId, fileId), eq(jobPhotosTable.companyId, companyId)))
    .limit(1);
  if (photo) return true;

  const [doc] = await tx
    .select({ id: jobDocumentsTable.id })
    .from(jobDocumentsTable)
    .where(and(eq(jobDocumentsTable.driveFileId, fileId), eq(jobDocumentsTable.companyId, companyId)))
    .limit(1);
  if (doc) return true;

  const [expense] = await tx
    .select({ id: jobExpensesTable.id })
    .from(jobExpensesTable)
    .where(and(eq(jobExpensesTable.receiptDriveFileId, fileId), eq(jobExpensesTable.companyId, companyId)))
    .limit(1);
  if (expense) return true;

  if (DRIVE_FILE_ID_PATTERN.test(fileId)) {
    const candidates = await tx
      .select({ notes: estimatesTable.notes })
      .from(estimatesTable)
      .where(and(eq(estimatesTable.companyId, companyId), like(estimatesTable.notes, `%${fileId}%`)));
    if (candidates.some((c) => quoteContainsDriveFile(c.notes, fileId))) return true;
  }

  return false;
}

// Member-worker file authorization: strictly assignment-scoped. Opaque
// Drive ids are NOT an authorization boundary — a worker who learns another
// job's driveFileId must still be denied, and the financial document
// categories the worker folder redacts (signed quotes, receipts, sub
// invoices) are denied even on the worker's own jobs. The job↔worker
// linkage is the same one the worker folder endpoint authorizes by:
// jobs.clientId ← leads.convertedToClientId ← lead_assignments.workerId.
async function isJobFileForAssignedWorker(
  tx: DbOrTx,
  fileId: string,
  workerId: number,
  companyId: number,
): Promise<boolean> {
  // 1) A photo the worker uploaded themselves — their own upload stays
  //    visible even if the assignment is later removed.
  const [ownPhoto] = await tx
    .select({ id: jobPhotosTable.id })
    .from(jobPhotosTable)
    .where(and(
      eq(jobPhotosTable.driveFileId, fileId),
      eq(jobPhotosTable.companyId, companyId),
      eq(jobPhotosTable.workerId, workerId),
    ))
    .limit(1);
  if (ownPhoto) return true;

  // 2) A photo on a job the worker is assigned to.
  const [photo] = await tx
    .select({ id: jobPhotosTable.id })
    .from(jobPhotosTable)
    .innerJoin(jobsTable, and(
      eq(jobsTable.id, jobPhotosTable.jobId),
      eq(jobsTable.companyId, companyId),
    ))
    .innerJoin(leadsTable, and(
      eq(leadsTable.convertedToClientId, jobsTable.clientId),
      eq(leadsTable.companyId, companyId),
      isNull(leadsTable.supersededByLeadId),
    ))
    .innerJoin(leadAssignmentsTable, and(
      eq(leadAssignmentsTable.leadId, leadsTable.id),
      eq(leadAssignmentsTable.workerId, workerId),
      eq(leadAssignmentsTable.companyId, companyId),
    ))
    .where(and(
      eq(jobPhotosTable.driveFileId, fileId),
      eq(jobPhotosTable.companyId, companyId),
    ))
    .limit(1);
  if (photo) return true;

  // 3) A document on an assigned job. The category gate runs in JS (not
  //    SQL) so the deny-list behavior is directly visible to route tests.
  const [doc] = await tx
    .select({ id: jobDocumentsTable.id, category: jobDocumentsTable.category })
    .from(jobDocumentsTable)
    .innerJoin(jobsTable, and(
      eq(jobsTable.id, jobDocumentsTable.jobId),
      eq(jobsTable.companyId, companyId),
    ))
    .innerJoin(leadsTable, and(
      eq(leadsTable.convertedToClientId, jobsTable.clientId),
      eq(leadsTable.companyId, companyId),
      isNull(leadsTable.supersededByLeadId),
    ))
    .innerJoin(leadAssignmentsTable, and(
      eq(leadAssignmentsTable.leadId, leadsTable.id),
      eq(leadAssignmentsTable.workerId, workerId),
      eq(leadAssignmentsTable.companyId, companyId),
    ))
    .where(and(
      eq(jobDocumentsTable.driveFileId, fileId),
      eq(jobDocumentsTable.companyId, companyId),
    ))
    .limit(1);
  if (doc && !WORKER_HIDDEN_DOC_CATEGORIES.has(doc.category)) return true;

  // 4) Customer-uploaded quote photos live in `estimates.notes` JSON.
  //    Estimates link to leads by estimateNumber == leads.rccNumber, so we
  //    scope the search to the worker's assigned leads instead of the
  //    company-wide LIKE search admins use.
  if (DRIVE_FILE_ID_PATTERN.test(fileId)) {
    const candidates = await tx
      .select({ notes: estimatesTable.notes })
      .from(estimatesTable)
      .innerJoin(leadsTable, and(
        eq(leadsTable.rccNumber, estimatesTable.estimateNumber),
        eq(leadsTable.companyId, companyId),
      ))
      .innerJoin(leadAssignmentsTable, and(
        eq(leadAssignmentsTable.leadId, leadsTable.id),
        eq(leadAssignmentsTable.workerId, workerId),
        eq(leadAssignmentsTable.companyId, companyId),
      ))
      .where(and(
        eq(estimatesTable.companyId, companyId),
        like(estimatesTable.notes, `%${fileId}%`),
      ));
    if (candidates.some((c) => quoteContainsDriveFile(c.notes, fileId))) return true;
  }

  return false;
}

async function isFileAuthorizedBySigningToken(tx: DbOrTx, fileId: string, signingToken: string): Promise<boolean> {
  const [tok] = await tx
    .select()
    .from(signingTokensTable)
    .where(eq(signingTokensTable.token, signingToken));
  if (!tok || tok.documentType !== "estimate") return false;
  const [est] = await tx
    .select({ notes: estimatesTable.notes })
    .from(estimatesTable)
    .where(eq(estimatesTable.id, tok.documentId));
  if (!est) return false;
  return quoteContainsDriveFile(est.notes, fileId);
}

async function resolveWorkerCompany(
  token: string,
): Promise<{ id: number; companyId: number; role: string } | null> {
  const [worker] = await db
    .select({ id: workersTable.id, companyId: workersTable.companyId, role: workersTable.role })
    .from(workersTable)
    .where(eq(workersTable.token, token));
  return worker ?? null;
}

router.get("/drive/files/:fileId", async (req, res) => {
  try {
    const { fileId } = req.params;
    if (!fileId) { res.status(400).json({ error: "fileId required" }); return; }

    const signingTokenParam = typeof req.query.signingToken === "string" ? req.query.signingToken : null;

    // Resolve the caller's identity (session admin or worker bearer) outside
    // the transaction; this only touches workersTable and is independent of
    // the file authorization snapshot.
    //
    // `req.isAuthenticated()` is true for BOTH admin sessions and worker
    // bearer tokens (the shared `authMiddleware` accepts both). We have to
    // distinguish them explicitly so admin-only files (e.g. tax forms) are
    // never reached on the worker-token code path. Worker-authed requests
    // have `req.user.id` shaped like `worker:<id>`.
    const userId = req.user?.id ?? "";
    const isWorkerTokenAuth = req.isAuthenticated() && String(userId).startsWith("worker:");
    const isSessionAdmin = req.isAuthenticated() && !isWorkerTokenAuth;
    let companyId: number | undefined;
    let workerId: number | undefined;
    // PM/foreman worker tokens keep company-wide access to job files (they
    // drive the admin-style folder views); plain "member" workers are
    // restricted to files on their own assignments.
    let isPmWorker = false;

    if (isSessionAdmin) {
      companyId = req.user?.companyId;
    } else if (isWorkerTokenAuth) {
      // PM/foreman worker token (authMiddleware only authorizes PM/foreman
      // roles as authenticated workers). Route them through the
      // worker-scoped authorization branch below so they can never reach
      // the admin-only tax-form check.
      companyId = req.user?.companyId;
      const numericId = Number(String(userId).slice("worker:".length));
      if (Number.isFinite(numericId)) workerId = numericId;
      isPmWorker = true;
    } else {
      const authHeader = req.headers.authorization;
      const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
      const queryToken = typeof req.query.token === "string" ? req.query.token : null;
      const token = bearerToken || queryToken;
      if (token) {
        const worker = await resolveWorkerCompany(token);
        if (worker) {
          companyId = worker.companyId;
          workerId = worker.id;
          isPmWorker = PM_ROLES.has(worker.role);
        }
      }
    }

    // Run all authorization lookups inside a single REPEATABLE READ
    // transaction so every read sees the same DB snapshot. This closes the
    // TOCTOU window where a file record could be deleted or reassigned
    // between sequential checks. The default Postgres READ COMMITTED isolation
    // would still let each statement see a different committed state.
    const allowed = await db.transaction(async (tx) => {
      if (signingTokenParam && (await isFileAuthorizedBySigningToken(tx, fileId, signingTokenParam))) {
        return true;
      }

      // Fall through to session/worker-scoped checks. If we don't have a
      // companyId here, the only credential offered was the (failed) signing
      // token and we cannot authorize against any tenant-scoped table.
      if (!companyId) return false;

      // Lead attachments are scoped to the assigned worker (or any admin in
      // the company). We check this BEFORE the broader company-wide check so
      // a worker who learns another lead's driveFileId can't bypass it.
      if (workerId !== undefined) {
        if (await isLeadAttachmentForAssignedWorker(tx, fileId, workerId, companyId)) return true;
        // Workers may fetch their OWN tax form so the portal can show
        // a "View" link next to the uploaded file. Other workers' tax
        // forms remain admin-only — this only matches when fileId is
        // the caller's own taxFormDriveFileId.
        if (await isOwnWorkerTaxForm(tx, fileId, workerId, companyId)) return true;
        // PM/foreman tokens keep the company-wide check (minus tax forms,
        // handled above) because their portals reuse the admin folder.
        if (isPmWorker) return isKnownDriveFileForCompany(tx, fileId, companyId);
        // Plain workers: strictly assignment-scoped, with the financial
        // document categories the worker folder redacts denied outright.
        return isJobFileForAssignedWorker(tx, fileId, workerId, companyId);
      }

      // Session-authed admin: company-wide access to lead attachments,
      // tax forms (admins only), and all other tracked files.
      if (await isLeadAttachmentForCompany(tx, fileId, companyId)) return true;
      if (await isWorkerTaxFormForCompany(tx, fileId, companyId)) return true;
      return isKnownDriveFileForCompany(tx, fileId, companyId);
    }, { isolationLevel: "repeatable read" });

    if (!allowed) {
      // Preserve the original response contract: a request that supplied no
      // resolvable identity (no session, no worker token, and either no
      // signing token or one that didn't authorize) gets 401, not 404.
      if (!companyId) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      res.status(404).json({ error: "File not found" });
      return;
    }

    const { stream, mimeType, size } = await downloadFileFromDrive(fileId);

    res.setHeader("Content-Type", mimeType);
    if (size) res.setHeader("Content-Length", size);
    res.setHeader("Cache-Control", "private, max-age=3600");

    const nodeStream = Readable.fromWeb(stream as WebReadableStream);
    nodeStream.pipe(res);
  } catch (err: unknown) {
    // The file may have been deleted in Drive between the authorization
    // snapshot and the download. Surface that as a 404 instead of a 500.
    if (isDriveNotFoundError(err)) {
      res.status(404).json({ error: "File not found" });
      return;
    }
    console.error("Drive file serve error:", err);
    res.status(500).json({ error: "Failed to serve file" });
  }
});

export default router;
