import { Router, type IRouter } from "express";
import { db, leadsTable, clientsTable, estimatesTable, invoicesTable, scheduleTable, jobsTable, jobDocumentsTable, workersTable, notificationsTable, leadAssignmentsTable, leadEstimatesTable, type Lead, type MaterialLineItem, type LaborLineItem } from "@workspace/db";
import { eq, lt, sql, inArray, and, desc, isNull } from "drizzle-orm";
import { randomBytes } from "crypto";
import { z } from "zod";
import {
  CreateLeadBody,
  UpdateLeadBody,
  AssignLeadBody,
  ConvertLeadBody,
} from "@workspace/api-zod";
import { requireAiCredit } from "../lib/aiQuota";
import { getJobFolderId, uploadFileToJobFolder, findFileInFolder, listFilesInFolderByPattern, deleteFileFromDrive, downloadFileFromDrive } from "../lib/googleDrive";
import { type QuotePdfPhoto, type QuotePdfData } from "../lib/quotePdf";
import { runInWorker } from "../lib/runInWorker";
import { readQuotePhotos } from "../lib/quotePhotos";
import { findExistingClient, findExistingLead, acquireClientDedupLock, deduplicateAll, supersedeCompetingLeadsOnInsert } from "../lib/dedup";
import { nextEstimateNumber, isEstimateNumberConflict } from "../lib/estimateNumber";
import { nextInvoiceNumber, isInvoiceNumberConflict } from "../lib/invoiceNumber";
import { createDraftInvoiceForCompletedLead } from "../lib/completedLeadInvoice";
import { sendOutlookEmail } from "../lib/outlookClient";
import { validateBody } from "../lib/validateBody";
import { readIdempotencyKey, isIdempotencyKeyConflict } from "../lib/idempotency";
import { recordLeadDeletionTombstone } from "../lib/leadTombstones";
import { generateLeadEstimate, LEAD_ESTIMATE_MODEL } from "../lib/leadEstimateAI";
import { getCompanyIdentity } from "../lib/companyIdentity";

// Refined assign schema. AssignLeadBody now carries `workerIds` +
// `primaryWorkerId` for multi-worker assignments, and still accepts the
// legacy `workerId` field for backwards-compatibility. The route
// normalizes both shapes into `{ workerIds, primaryWorkerId }` after
// validation; see normalizeAssignBody below.
const AssignLeadInput = AssignLeadBody.superRefine((b, ctx) => {
  const hasLegacy = b.workerId !== undefined;
  const hasNew = b.workerIds !== undefined;
  if (!hasLegacy && !hasNew) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Provide either `workerIds` or legacy `workerId`",
      path: ["workerIds"],
    });
    return;
  }
  if (hasLegacy && hasNew) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Pass either `workerIds` or `workerId`, not both",
      path: ["workerIds"],
    });
    return;
  }
  if (hasLegacy) {
    if (b.workerId !== null && !(Number.isInteger(b.workerId) && (b.workerId as number) > 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "workerId must be a positive integer or null",
        path: ["workerId"],
      });
    }
    return;
  }
  // New shape: workerIds is set.
  const ids = b.workerIds ?? [];
  if (!Array.isArray(ids) || ids.some((id) => !(Number.isInteger(id) && id > 0))) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "workerIds must be an array of positive integers",
      path: ["workerIds"],
    });
    return;
  }
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "workerIds must not contain duplicates",
      path: ["workerIds"],
    });
    return;
  }
  if (ids.length === 0) {
    // Unassigning — primaryWorkerId is ignored.
    return;
  }
  if (b.primaryWorkerId == null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "primaryWorkerId is required when assigning at least one worker",
      path: ["primaryWorkerId"],
    });
    return;
  }
  if (!ids.includes(b.primaryWorkerId)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "primaryWorkerId must be one of the workerIds",
      path: ["primaryWorkerId"],
    });
  }
});

// Normalize legacy `{ workerId }` body into the new
// `{ workerIds, primaryWorkerId }` shape so the handler has one code path.
function normalizeAssignBody(parsed: z.infer<typeof AssignLeadBody>): {
  workerIds: number[];
  primaryWorkerId: number | null;
} {
  if (parsed.workerIds !== undefined) {
    return {
      workerIds: parsed.workerIds,
      primaryWorkerId: parsed.workerIds.length === 0 ? null : (parsed.primaryWorkerId ?? null),
    };
  }
  // Legacy: workerId set (possibly null).
  const wid = parsed.workerId ?? null;
  if (wid == null) return { workerIds: [], primaryWorkerId: null };
  return { workerIds: [wid], primaryWorkerId: wid };
}

// Drizzle's transaction callback receiver. Used to type the `tx` arg
// in helpers shared between top-level `db` calls and `db.transaction()`
// blocks without leaking `any` into the assignment core path.
type LeadAssignmentsTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Every mutation that rewrites lead_assignments must first lock the relevant
// lead row(s). The ordinary admin assignment path locks one lead; marketplace
// acceptance locks every active lead tied to the job's client before it
// rechecks whether any assignment exists. This gives both paths the same
// serialization point without locking the broader jobs table in the ordinary
// assignment flow.
export async function lockLeadForAssignment(
  tx: LeadAssignmentsTx,
  companyId: number,
  leadId: number,
): Promise<void> {
  await tx.execute(sql`
    SELECT ${leadsTable.id}
    FROM ${leadsTable}
    WHERE ${leadsTable.companyId} = ${companyId}
      AND ${leadsTable.id} = ${leadId}
    FOR UPDATE
  `);
}

export async function lockClientLeadsForAssignment(
  tx: LeadAssignmentsTx,
  companyId: number,
  clientId: number,
): Promise<void> {
  await tx.execute(sql`
    SELECT ${leadsTable.id}
    FROM ${leadsTable}
    WHERE ${leadsTable.companyId} = ${companyId}
      AND ${leadsTable.convertedToClientId} = ${clientId}
      AND ${leadsTable.supersededByLeadId} IS NULL
      AND ${leadsTable.archivedAt} IS NULL
    ORDER BY ${leadsTable.id}
    FOR UPDATE
  `);
}

// Batch-fetch lead_assignments rows for a set of lead IDs and group them
// by leadId. Returns an empty map when `leadIds` is empty. The result is
// used by `formatLead` to attach the `assignedWorkers` array, and is
// exported so other routes (e.g. /jobs, /jobs/pending-schedule) can show
// the full crew on scheduled-lead cards without re-implementing the join.
export async function getLeadAssignmentsMap(
  leadIds: number[],
  companyId: number,
): Promise<Map<number, Array<{ workerId: number; workerName: string | null; isPrimary: boolean }>>> {
  const map = new Map<number, Array<{ workerId: number; workerName: string | null; isPrimary: boolean }>>();
  if (leadIds.length === 0) return map;
  const rows = await db
    .select({
      leadId: leadAssignmentsTable.leadId,
      workerId: leadAssignmentsTable.workerId,
      workerName: workersTable.name,
      isPrimary: leadAssignmentsTable.isPrimary,
    })
    .from(leadAssignmentsTable)
    .leftJoin(workersTable, eq(workersTable.id, leadAssignmentsTable.workerId))
    .where(and(
      eq(leadAssignmentsTable.companyId, companyId),
      inArray(leadAssignmentsTable.leadId, leadIds),
    ));
  for (const r of rows) {
    const arr = map.get(r.leadId) ?? [];
    arr.push({ workerId: r.workerId, workerName: r.workerName ?? null, isPrimary: r.isPrimary });
    map.set(r.leadId, arr);
  }
  // Stable order: primary first, then by workerId. Keeps client diffs small.
  for (const arr of map.values()) {
    arr.sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.workerId - b.workerId;
    });
  }
  return map;
}

// Replace a lead's full set of worker assignments. The transaction:
//   1. Deletes rows for workers no longer assigned.
//   2. Upserts rows for the new set, flipping `is_primary` to match
//      `primaryWorkerId` exactly (at most one true row per lead).
//   3. Mirrors `primaryWorkerId` to `leads.assigned_worker_id` so payroll
//      and any legacy queries on the denormalized column keep working.
//
// Callers are expected to have already validated company + active status
// of every worker in `workerIds`.
export async function setLeadAssignments(
  tx: LeadAssignmentsTx,
  companyId: number,
  leadId: number,
  workerIds: number[],
  primaryWorkerId: number | null,
): Promise<void> {
  const existing: Array<{ workerId: number; isPrimary: boolean }> = await tx
    .select({
      workerId: leadAssignmentsTable.workerId,
      isPrimary: leadAssignmentsTable.isPrimary,
    })
    .from(leadAssignmentsTable)
    .where(and(
      eq(leadAssignmentsTable.companyId, companyId),
      eq(leadAssignmentsTable.leadId, leadId),
    ));
  const existingIds = new Set(existing.map((r) => r.workerId));
  const newSet = new Set(workerIds);

  const toRemove = existing.filter((r) => !newSet.has(r.workerId)).map((r) => r.workerId);
  if (toRemove.length > 0) {
    await tx
      .delete(leadAssignmentsTable)
      .where(and(
        eq(leadAssignmentsTable.companyId, companyId),
        eq(leadAssignmentsTable.leadId, leadId),
        inArray(leadAssignmentsTable.workerId, toRemove),
      ));
  }

  const toInsert = workerIds.filter((id) => !existingIds.has(id));
  if (toInsert.length > 0) {
    await tx.insert(leadAssignmentsTable).values(
      toInsert.map((workerId) => ({
        companyId,
        leadId,
        workerId,
        isPrimary: workerId === primaryWorkerId,
      })),
    );
  }

  // Fix is_primary on rows that already existed but flipped role. We do
  // this in two passes (true then false) so we never leave the table with
  // zero or two primaries mid-transaction.
  if (primaryWorkerId != null && existingIds.has(primaryWorkerId)) {
    await tx
      .update(leadAssignmentsTable)
      .set({ isPrimary: true, updatedAt: new Date() })
      .where(and(
        eq(leadAssignmentsTable.companyId, companyId),
        eq(leadAssignmentsTable.leadId, leadId),
        eq(leadAssignmentsTable.workerId, primaryWorkerId),
      ));
  }
  // Demote any pre-existing primaries that aren't the new primary.
  const stalePrimaries = existing
    .filter((r) => r.isPrimary && newSet.has(r.workerId) && r.workerId !== primaryWorkerId)
    .map((r) => r.workerId);
  if (stalePrimaries.length > 0) {
    await tx
      .update(leadAssignmentsTable)
      .set({ isPrimary: false, updatedAt: new Date() })
      .where(and(
        eq(leadAssignmentsTable.companyId, companyId),
        eq(leadAssignmentsTable.leadId, leadId),
        inArray(leadAssignmentsTable.workerId, stalePrimaries),
      ));
  }

  // Mirror the primary onto the denormalized `assigned_worker_id` column.
  await tx
    .update(leadsTable)
    .set({ assignedWorkerId: primaryWorkerId, updatedAt: new Date() })
    .where(and(
      eq(leadsTable.id, leadId),
      eq(leadsTable.companyId, companyId),
    ));
}

// POST /leads/from-quote and the dedup/convert/send-reminder helpers don't
// have generated body schemas (the customer-portal /from-quote endpoint is
// a thin compatibility layer, the others take no body). Define minimal
// schemas here so the helper rejects garbage like `email: 17`.
const LeadsFromQuoteBody = z.object({
  firstName: z.string().nullish(),
  lastName: z.string().nullish(),
  email: z.string().nullish(),
  phone: z.string().nullish(),
  address: z.string().nullish(),
  projectType: z.string().nullish(),
  estimatedValue: z.string().nullish(),
  notes: z.string().nullish(),
  clientId: z.number().int().positive().nullish(),
  rccNumber: z.string().nullish(),
});

// Schema for routes that take no body (e.g. POST /leads/:id/refresh-quote-pdf
// and POST /leads/:id/regenerate-portal-token). Coerce undefined → {} so
// callers can omit the request body entirely, and reject unexpected fields
// so we don't silently accept misshapen requests.
const EmptyBody = z.preprocess((v) => v ?? {}, z.object({}).strict());

const router: IRouter = Router();

function parseQuoteData(notes: string | null): any {
  if (!notes) return {};
  try {
    const parsed = JSON.parse(notes);
    if (parsed && parsed._quoteData) return parsed;
  } catch {}
  return {};
}

async function uploadQuotePdfToDrive(
  clientId: number | null,
  rccNumber: string | null,
  jobTitle: string,
) {
  if (!clientId) return;

  const trimmedRcc = rccNumber?.trim() || null;
  const [estimate] = trimmedRcc
    ? await db
        .select()
        .from(estimatesTable)
        .where(and(
          eq(estimatesTable.clientId, clientId),
          eq(estimatesTable.estimateNumber, trimmedRcc),
        ))
        .orderBy(desc(estimatesTable.createdAt))
    : await db
        .select()
        .from(estimatesTable)
        .where(eq(estimatesTable.clientId, clientId))
        .orderBy(desc(estimatesTable.createdAt));
  if (!estimate) return;

  const [job] = await db
    .select({ id: jobsTable.id })
    .from(jobsTable)
    .where(eq(jobsTable.clientId, clientId))
    .orderBy(desc(jobsTable.id));
  if (!job) return;

  const [client] = await db
    .select({ firstName: clientsTable.firstName, lastName: clientsTable.lastName })
    .from(clientsTable)
    .where(eq(clientsTable.id, clientId));
  const clientName = client
    ? `${client.firstName} ${client.lastName}`.trim()
    : `Client #${clientId}`;

  const fileName = `Quote_${estimate.estimateNumber || estimate.id}.pdf`;
  // Version marker: bump this string whenever the on-disk PDF layout changes,
  // so old-format PDFs are deleted and re-uploaded on next backfill.
  const PDF_VERSION_TAG = "[v3]";
  const docNotes = `${PDF_VERSION_TAG} Auto-generated quote PDF for estimate #${estimate.estimateNumber}`;

  // Fast-path: only skip when an existing job_documents row is already at the current PDF version.
  const existingDocs = await db
    .select({ id: jobDocumentsTable.id, notes: jobDocumentsTable.notes, driveFileId: jobDocumentsTable.driveFileId })
    .from(jobDocumentsTable)
    .where(and(
      eq(jobDocumentsTable.jobId, job.id),
      eq(jobDocumentsTable.fileName, fileName),
      eq(jobDocumentsTable.category, "signed-quote"),
    ));
  const upToDate = existingDocs.find((d) => (d.notes || "").includes(PDF_VERSION_TAG));
  if (upToDate) {
    console.log(`[Quote PDF] Skipped ${fileName} (already at ${PDF_VERSION_TAG}) for job ${job.id}`);
    return;
  }

  const folderId = await getJobFolderId(estimate.companyId, rccNumber, jobTitle);

  // Stale rows / files exist — purge them so we re-upload the current format.
  if (existingDocs.length > 0) {
    for (const stale of existingDocs) {
      if (!stale.driveFileId) continue;
      try {
        await deleteFileFromDrive(stale.driveFileId);
      } catch (err) {
        console.warn(`[Quote PDF] Could not delete stale Drive file ${stale.driveFileId}:`, err);
      }
    }
    await db.delete(jobDocumentsTable).where(inArray(jobDocumentsTable.id, existingDocs.map((d) => d.id)));
  }
  // Also clear any orphaned Drive file with the same name (no DB row).
  const existingDriveFile = await findFileInFolder(fileName, folderId);
  if (existingDriveFile) {
    try {
      await deleteFileFromDrive(existingDriveFile.id);
    } catch (err) {
      console.warn(`[Quote PDF] Could not delete orphaned Drive file ${existingDriveFile.id}:`, err);
    }
  }

  const quoteData = parseQuoteData(estimate.notes);

  // Fetch attached project photos so we can embed them in the PDF.
  const photoMeta = readQuotePhotos(estimate.notes);
  const photos: QuotePdfPhoto[] = [];
  for (const meta of photoMeta) {
    try {
      const { stream } = await downloadFileFromDrive(meta.driveFileId);
      const reader = stream.getReader();
      const parts: Uint8Array[] = [];
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) parts.push(value);
      }
      photos.push({
        buffer: Buffer.concat(parts),
        fileName: meta.fileName,
        mimeType: meta.mimeType,
      });
    } catch (err) {
      console.warn(`[Quote PDF] Could not download photo ${meta.driveFileId} for embedding:`, err);
    }
  }

  const pdfBytes = await runInWorker<Uint8Array, QuotePdfData>("quotePdfWorker", {
    customerTerms: estimate.customerTerms as QuotePdfData["customerTerms"],
    companyId: estimate.companyId ?? null,
    estimateNumber: estimate.estimateNumber ?? String(estimate.id),
    date: quoteData.date || (estimate.createdAt ? estimate.createdAt.toISOString() : new Date().toISOString()),
    clientName: quoteData.clientName || clientName,
    clientEmail: quoteData.clientEmail,
    clientPhone: quoteData.clientPhone,
    clientAddress: quoteData.clientAddress,
    projectManagerName: quoteData.projectManagerName,
    projectManagerPhone: quoteData.projectManagerPhone,
    permitNeeded: !!quoteData.permitNeeded,
    governmentContract: !!quoteData.governmentContract,
    solicitationNumber: typeof quoteData.solicitationNumber === "string" ? quoteData.solicitationNumber : "",
    commercial: !!quoteData.commercial,
    scopeOfWork: quoteData.scopeOfWork || "",
    lineItems: (estimate.lineItems as any[]) || [],
    subtotal: Number(estimate.subtotal ?? 0),
    taxRate: Number(estimate.taxRate ?? 0),
    taxAmount: Number(estimate.taxAmount ?? 0),
    total: Number(estimate.total ?? 0),
    depositScheduling: quoteData.deposits?.scheduling,
    depositCommencement: quoteData.deposits?.commencement,
    depositCompletion: quoteData.deposits?.completion,
    additionalNotes: quoteData.additionalNotes || "",
    clientSignature: quoteData.clientSignature,
    contractorSignature: quoteData.contractorSignature,
    clientSignedAt: quoteData.clientSignedAt,
    contractorSignedAt: quoteData.contractorSignedAt,
    photos,
  });
  const pdfBuffer = Buffer.from(pdfBytes.buffer, pdfBytes.byteOffset, pdfBytes.byteLength);

  const { driveFileId } = await uploadFileToJobFolder(estimate.companyId, rccNumber, jobTitle, pdfBuffer, fileName, "application/pdf");

  await db.insert(jobDocumentsTable).values({
    jobId: job.id,
    driveFileId,
    fileName,
    fileType: "application/pdf",
    category: "signed-quote",
    notes: docNotes,
    companyId: estimate.companyId,
  });

  console.log(`[Quote PDF] Uploaded ${fileName} to Drive for job ${job.id}`);
}

async function cleanupDuplicateQuotePdfs(companyId: number, rccNumber: string | null, jobTitle: string, jobId: number) {
  const folderId = await getJobFolderId(companyId, rccNumber, jobTitle);
  const allQuotes = await listFilesInFolderByPattern(folderId, "Quote_");
  // Group by exact filename and keep most recently modified per name
  const byName = new Map<string, { id: string; modifiedTime: string }[]>();
  for (const f of allQuotes) {
    if (!(f.name.startsWith("Quote_") || f.name.startsWith("RCC_Quote_")) || !f.name.endsWith(".pdf")) continue;
    const arr = byName.get(f.name) || [];
    arr.push({ id: f.id, modifiedTime: f.modifiedTime });
    byName.set(f.name, arr);
  }
  let deleted = 0;
  for (const [name, files] of byName) {
    if (files.length <= 1) continue;
    files.sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime));
    const keeper = files[0];
    const dupes = files.slice(1);
    for (const d of dupes) {
      try {
        await deleteFileFromDrive(d.id);
        deleted++;
      } catch (err) {
        console.error(`[Cleanup] Failed to delete duplicate Drive file ${d.id}:`, err);
      }
    }
    // Remove extra job-document rows for this filename, keep one pointed at keeper
    const docs = await db
      .select()
      .from(jobDocumentsTable)
      .where(and(eq(jobDocumentsTable.jobId, jobId), eq(jobDocumentsTable.fileName, name)));
    if (docs.length > 0) {
      const keepDoc = docs.find((d) => d.driveFileId === keeper.id) || docs[0];
      await db.update(jobDocumentsTable)
        .set({ driveFileId: keeper.id })
        .where(eq(jobDocumentsTable.id, keepDoc.id));
      const deleteIds = docs.filter((d) => d.id !== keepDoc.id).map((d) => d.id);
      if (deleteIds.length > 0) {
        await db.delete(jobDocumentsTable).where(inArray(jobDocumentsTable.id, deleteIds));
      }
    }
  }
  if (deleted > 0) {
    console.log(`[Cleanup] Removed ${deleted} duplicate quote PDFs for job ${jobId}`);
  }

  // DB-side dedup: even if Drive has only one copy, the job_documents table
  // may have multiple signed-quote rows for the same filename from prior runs.
  const allDocs = await db
    .select()
    .from(jobDocumentsTable)
    .where(and(eq(jobDocumentsTable.jobId, jobId), eq(jobDocumentsTable.category, "signed-quote")));
  const docsByName = new Map<string, typeof allDocs>();
  for (const d of allDocs) {
    const arr = docsByName.get(d.fileName) || [];
    arr.push(d);
    docsByName.set(d.fileName, arr);
  }
  let dbDeleted = 0;
  for (const [, docs] of docsByName) {
    if (docs.length <= 1) continue;
    docs.sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
    const keep = docs[0];
    const removeIds = docs.slice(1).map((d) => d.id);
    if (removeIds.length > 0) {
      await db.delete(jobDocumentsTable).where(inArray(jobDocumentsTable.id, removeIds));
      dbDeleted += removeIds.length;
    }
    void keep;
  }
  if (dbDeleted > 0) {
    console.log(`[Cleanup] Removed ${dbDeleted} duplicate signed-quote DB rows for job ${jobId}`);
  }
  return deleted + dbDeleted;
}

router.get("/leads", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const { stage, includeSuperseded } = req.query as { stage?: string; includeSuperseded?: string };
    // Default behavior: hide leads that have been superseded by a newer
    // entry for the same client so the Lead Pipeline shows at most one
    // active card per customer. Callers that need the full history (an
    // admin "show archived" toggle, dedup-tooling, debugging) can set
    // ?includeSuperseded=true to opt back in.
    const showSuperseded = includeSuperseded === "true" || includeSuperseded === "1";

    const conditions = [eq(leadsTable.companyId, companyId)];
    if (stage) conditions.push(eq(leadsTable.stage, stage));
    if (!showSuperseded) conditions.push(isNull(leadsTable.supersededByLeadId));
    // Hide leads soft-archived because their job's invoice was marked paid.
    conditions.push(isNull(leadsTable.archivedAt));

    const leads = await db
      .select()
      .from(leadsTable)
      .where(and(...conditions))
      .orderBy(leadsTable.createdAt);
    const assignmentsMap = await getLeadAssignmentsMap(leads.map((l) => l.id), companyId);
    res.json(leads.map((l) => formatLead(l, assignmentsMap.get(l.id) ?? [])));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch leads" });
  }
});

router.post("/leads", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    // CreateLeadBody does not include `assignedWorkerId`, so the schema
    // validation also strips it — assignment is owned exclusively by the
    // dedicated PUT /leads/:id/assign endpoint and must never be mass-
    // assigned through the generic create endpoint.
    const parsed = validateBody(req, res, CreateLeadBody);
    if (!parsed) return;

    // When `clientId` is supplied (the "Add separate lead" action on the
    // Clients page), this is an *explicit* multi-lead request: the caller
    // already knows this client exists and wants another lead row tied to
    // them. We verify the client belongs to this tenant, copy any missing
    // contact fields from the client record, skip the findExistingLead
    // short-circuit and skip the supersede pass below — otherwise the
    // second lead would either be returned as the first one or be
    // auto-archived seconds after creation, defeating the whole point.
    let prelinkedClientId: number | null = null;
    let clientFill: { firstName: string; lastName: string; company: string | null; email: string | null; phone: string | null; address: string | null } | null = null;
    if (parsed.clientId != null) {
      const [client] = await db
        .select({
          id: clientsTable.id,
          firstName: clientsTable.firstName,
          lastName: clientsTable.lastName,
          company: clientsTable.company,
          email: clientsTable.email,
          phone: clientsTable.phone,
          address: clientsTable.address,
        })
        .from(clientsTable)
        .where(and(eq(clientsTable.id, parsed.clientId), eq(clientsTable.companyId, companyId), isNull(clientsTable.deletedAt)));
      if (!client) return void res.status(404).json({ error: "Client not found" });
      prelinkedClientId = client.id;
      clientFill = client;
    }

    // Strip the wrapper-only `clientId` field from the validated body
    // before merging in client fallback values — clientId is not a column
    // on leadsTable, it's only an instruction for this handler.
    const { clientId: _wrapperClientId, ...parsedLead } = parsed as typeof parsed & { clientId?: number | null };
    void _wrapperClientId;
    const body = {
      ...parsedLead,
      company: parsedLead.company ?? clientFill?.company ?? null,
      email: parsedLead.email ?? clientFill?.email ?? null,
      phone: parsedLead.phone ?? clientFill?.phone ?? null,
      // CreateLeadBody doesn't expose `address` directly, but the leads
      // table does — when prelinking to an existing client we copy the
      // client's address onto the new lead so the resulting record matches
      // what the user would expect from "Add separate lead".
      address: clientFill?.address ?? null,
      projectedStartDate: parsedLead.projectedStartDate === "" ? null : parsedLead.projectedStartDate,
      // Drizzle's decimal column type expects a string at write time; the
      // OpenAPI schema exposes payout as a number, so coerce here. A direct
      // key (not a conditional spread) is required so the resulting type is
      // string|null rather than a union that still includes number.
      payout: parsedLead.payout != null ? String(parsedLead.payout) : parsedLead.payout,
    };

    if (prelinkedClientId == null) {
      const existingLeadId = await findExistingLead(body.firstName, body.lastName, body.phone, body.email, companyId);
      if (existingLeadId) {
        const [existing] = await db.select().from(leadsTable).where(eq(leadsTable.id, existingLeadId));
        if (existing) {
          const assignmentsMap = await getLeadAssignmentsMap([existing.id], companyId);
          return void res.json(formatLead(existing, assignmentsMap.get(existing.id) ?? []));
        }
      }
    }

    // A freshly added lead is just a lead — no client, no estimate, no
    // `convertedToClientId`. The "convert to client" side-effects only run
    // when the lead is explicitly moved to scheduled or completed via PUT
    // /leads/:id (or POST /leads/:id/convert). Pre-creating a client here
    // made the Lead Pipeline mis-label brand-new leads as "Converted to
    // Client" and hid the explicit conversion flow on the kanban card.
    //
    // We still allocate an `rccNumber` from the shared estimate counter so
    // the lead has a stable tracking identifier the UI can show on the
    // card; no row is inserted into `estimates` for it.
    const result = await db.transaction(async (tx) => {
      const [lead] = await tx
        .insert(leadsTable)
        .values({
          ...body,
          companyId,
          // Pre-link to the client when the caller passed clientId so the
          // "Add separate lead" action immediately associates the new
          // lead with the existing customer record.
          ...(prelinkedClientId != null ? { convertedToClientId: prelinkedClientId } : {}),
        })
        .returning();

      // Allocate an rcc tracking identifier if the body didn't supply one.
      // We update the row in-place so the supersede pass below sees the
      // canonical lead state when it re-reads.
      let assignedRccNumber: string | null = null;
      if (!lead.rccNumber) {
        assignedRccNumber = await nextEstimateNumber(companyId, tx);
        await tx.update(leadsTable).set({ rccNumber: assignedRccNumber }).where(eq(leadsTable.id, lead.id));
      }

      // Auto-archive any older active leads for the same client (or
      // matching contact info) so the pipeline doesn't accumulate
      // duplicate cards from re-quotes / portal resubmits / manual
      // entries. Runs inside the transaction so the new lead and its
      // supersede effect commit atomically — half-applied state would
      // re-introduce the very clutter this is meant to prevent.
      // Note: post-rebase, POST /leads no longer pre-creates a client,
      // so the new lead's convertedToClientId is whatever the request
      // body supplied (typically null); supersedeCompetingLeadsOnInsert
      // falls back to email / phone+name matching in that case.
      const newLeadRow: Lead = {
        ...lead,
        rccNumber: lead.rccNumber ?? assignedRccNumber,
      };
      // Skip the supersede pass when the caller explicitly pre-linked
      // this lead to an existing client — that path is "add ANOTHER lead
      // for the same customer", which is the one case where having
      // multiple active leads per client is intentional. Running the
      // helper here would immediately auto-archive the brand-new row.
      if (prelinkedClientId == null) {
        try {
          await supersedeCompetingLeadsOnInsert(tx, companyId, newLeadRow);
        } catch (err) {
          console.error("[Leads] supersede on insert failed (non-fatal):", err);
        }
      }

      // Re-read the new lead after the supersede pass — if the existing
      // pipeline already had a "scheduled" / "completed" lead for this
      // client, the helper will have marked the new row itself as
      // superseded, and the response should reflect that so the UI knows
      // not to show another card.
      const [refreshed] = await tx.select().from(leadsTable).where(eq(leadsTable.id, lead.id));
      return refreshed ?? newLeadRow;
    });

    const assignmentsMap = await getLeadAssignmentsMap([result.id], companyId);
    res.status(201).json(formatLead(result, assignmentsMap.get(result.id) ?? []));
  } catch (err) {
    if (isEstimateNumberConflict(err)) {
      console.error("Estimate number conflict during lead creation:", err);
      return void res.status(409).json({ error: "Estimate number conflict, please retry" });
    }
    console.error(err);
    res.status(500).json({ error: "Failed to create lead" });
  }
});

router.get("/leads/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const [lead] = await db.select().from(leadsTable).where(and(eq(leadsTable.id, parseInt(req.params.id)), eq(leadsTable.companyId, companyId)));
    if (!lead) return void res.status(404).json({ error: "Lead not found" });
    const assignmentsMap = await getLeadAssignmentsMap([lead.id], companyId);
    res.json(formatLead(lead, assignmentsMap.get(lead.id) ?? []));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch lead" });
  }
});

// ---------------------------------------------------------------------------
// AI material + labor estimate (Claude). One estimate row per lead. The
// office fills in `scope_details`; Claude either asks clarifying questions
// (status "needs_input") or returns a market-priced material list + a
// labor-hours breakdown (status "ready"). Both are then editable.
// ---------------------------------------------------------------------------

// Return the current estimate row for a lead (or null if none yet).
router.get("/leads/:id/ai-estimate", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const leadId = parseInt(req.params.id);
    if (!Number.isInteger(leadId)) return void res.status(400).json({ error: "Invalid lead id" });

    const [lead] = await db
      .select({ id: leadsTable.id, scopeDetails: leadsTable.scopeDetails })
      .from(leadsTable)
      .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)));
    if (!lead) return void res.status(404).json({ error: "Lead not found" });

    const [estimate] = await db
      .select()
      .from(leadEstimatesTable)
      .where(and(eq(leadEstimatesTable.leadId, leadId), eq(leadEstimatesTable.companyId, companyId)));

    res.json({ scopeDetails: lead.scopeDetails ?? null, estimate: estimate ?? null });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch estimate" });
  }
});

const AiEstimateGenerateBody = z.object({
  scopeDetails: z.string().max(20000).optional(),
  answers: z.array(z.string().max(2000)).max(50).optional(),
});

// Generate (or regenerate) the estimate via Claude. Persists scope_details on
// the lead when provided, then upserts the lead_estimates row.
router.post("/leads/:id/ai-estimate", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const leadId = parseInt(req.params.id);
    if (!Number.isInteger(leadId)) return void res.status(400).json({ error: "Invalid lead id" });

    const parsed = AiEstimateGenerateBody.safeParse(req.body ?? {});
    if (!parsed.success) return void res.status(400).json({ error: "Invalid request body" });

    const [lead] = await db
      .select()
      .from(leadsTable)
      .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)));
    if (!lead) return void res.status(404).json({ error: "Lead not found" });

    // Resolve the scope: explicit body wins, else the stored lead scope.
    const scopeDetails = (parsed.data.scopeDetails ?? lead.scopeDetails ?? "").trim();
    if (!scopeDetails) {
      return void res.status(400).json({ error: "Add scope details before generating an estimate." });
    }

    // Persist scope on the lead if it was (re)supplied so it survives reloads.
    if (parsed.data.scopeDetails !== undefined && parsed.data.scopeDetails.trim() !== (lead.scopeDetails ?? "")) {
      await db
        .update(leadsTable)
        .set({ scopeDetails, updatedAt: new Date() })
        .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)));
    }

    // Pull any prior questions so answers can be aligned to them.
    const [existing] = await db
      .select()
      .from(leadEstimatesTable)
      .where(and(eq(leadEstimatesTable.leadId, leadId), eq(leadEstimatesTable.companyId, companyId)));
    const priorQuestions = (existing?.questions as string[] | null) ?? undefined;

    const clientName = [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim() || null;

    if (!(await requireAiCredit(companyId, res))) return;
    let result;
    try {
      result = await generateLeadEstimate({
        projectType: lead.projectType,
        scopeDetails,
        address: lead.address,
        estimatedValue: lead.estimatedValue,
        clientName,
        priorQuestions,
        answers: parsed.data.answers,
      });
    } catch (aiErr) {
      console.error("AI estimate generation failed", aiErr);
      return void res.status(502).json({ error: "The AI estimator could not be reached. Please try again." });
    }

    const now = new Date();
    const base = {
      companyId,
      leadId,
      scopeDetails,
      answers: parsed.data.answers ?? null,
      model: LEAD_ESTIMATE_MODEL,
      generatedAt: now,
      updatedAt: now,
    };

    const values = result.needsInput
      ? {
          ...base,
          status: "needs_input" as const,
          questions: result.questions,
          materials: null,
          materialsBudget: null,
          laborHours: null,
          laborBreakdown: null,
          summary: null,
        }
      : {
          ...base,
          status: "ready" as const,
          // Keep the questions that were answered for the audit trail.
          questions: priorQuestions ?? null,
          materials: result.materials,
          materialsBudget: result.materialsBudget.toFixed(2),
          laborHours: result.laborHours.toFixed(2),
          laborBreakdown: result.laborBreakdown,
          summary: result.summary,
        };

    const [row] = await db
      .insert(leadEstimatesTable)
      .values(values)
      .onConflictDoUpdate({ target: leadEstimatesTable.leadId, set: values })
      .returning();

    res.json({ estimate: row });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to generate estimate" });
  }
});

const MaterialLineSchema = z.object({
  name: z.string().max(300),
  quantity: z.number().finite(),
  unit: z.string().max(50),
  unitPrice: z.number().finite(),
  total: z.number().finite(),
});
const LaborLineSchema = z.object({
  task: z.string().max(300),
  hours: z.number().finite(),
});
const AiEstimateEditBody = z.object({
  materials: z.array(MaterialLineSchema).max(200),
  laborBreakdown: z.array(LaborLineSchema).max(200),
  summary: z.string().max(5000).optional(),
});

// Save office edits to the material list / labor breakdown. Budget and total
// hours are recomputed from the line items so they always stay consistent.
router.put("/leads/:id/ai-estimate", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const leadId = parseInt(req.params.id);
    if (!Number.isInteger(leadId)) return void res.status(400).json({ error: "Invalid lead id" });

    const parsed = AiEstimateEditBody.safeParse(req.body ?? {});
    if (!parsed.success) return void res.status(400).json({ error: "Invalid estimate payload" });

    const round2 = (n: number) => Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
    const materials: MaterialLineItem[] = parsed.data.materials.map((m) => ({
      name: m.name.trim() || "Item",
      quantity: round2(m.quantity),
      unit: m.unit.trim() || "each",
      unitPrice: round2(m.unitPrice),
      total: round2(m.total),
    }));
    const laborBreakdown: LaborLineItem[] = parsed.data.laborBreakdown.map((l) => ({
      task: l.task.trim() || "Labor",
      hours: round2(l.hours),
    }));
    const materialsBudget = round2(materials.reduce((s, m) => s + m.total, 0));
    const laborHours = round2(laborBreakdown.reduce((s, l) => s + l.hours, 0));

    const [row] = await db
      .update(leadEstimatesTable)
      .set({
        status: "ready",
        materials,
        materialsBudget: materialsBudget.toFixed(2),
        laborHours: laborHours.toFixed(2),
        laborBreakdown,
        summary: parsed.data.summary ?? undefined,
        updatedAt: new Date(),
      })
      .where(and(eq(leadEstimatesTable.leadId, leadId), eq(leadEstimatesTable.companyId, companyId)))
      .returning();

    if (!row) return void res.status(404).json({ error: "No estimate to update" });
    res.json({ estimate: row });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to save estimate" });
  }
});

// ---------------------------------------------------------------------------
// Crew planned hours. Lists the workers assigned to a lead with their
// classification + planned labor hours, and lets the office edit those hours.
// W2 planned hours feed the payroll Drafts tab.
// ---------------------------------------------------------------------------
router.get("/leads/:id/crew", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const leadId = parseInt(req.params.id);
    if (!Number.isInteger(leadId)) return void res.status(400).json({ error: "Invalid lead id" });

    const [lead] = await db
      .select({ id: leadsTable.id })
      .from(leadsTable)
      .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)));
    if (!lead) return void res.status(404).json({ error: "Lead not found" });

    const rows = await db
      .select({
        workerId: leadAssignmentsTable.workerId,
        workerName: workersTable.name,
        classification: workersTable.classification,
        isPrimary: leadAssignmentsTable.isPrimary,
        plannedHours: leadAssignmentsTable.plannedHours,
      })
      .from(leadAssignmentsTable)
      .leftJoin(workersTable, eq(workersTable.id, leadAssignmentsTable.workerId))
      .where(and(eq(leadAssignmentsTable.companyId, companyId), eq(leadAssignmentsTable.leadId, leadId)));

    const crew = rows
      .map((r) => ({
        workerId: r.workerId,
        workerName: r.workerName ?? null,
        classification: r.classification ?? "w2",
        isPrimary: r.isPrimary,
        plannedHours: r.plannedHours != null ? Number(r.plannedHours) : null,
      }))
      .sort((a, b) => (a.isPrimary !== b.isPrimary ? (a.isPrimary ? -1 : 1) : a.workerId - b.workerId));

    res.json({ crew });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch crew" });
  }
});

const CrewHoursBody = z.object({
  entries: z
    .array(z.object({ workerId: z.number().int().positive(), plannedHours: z.number().finite().min(0).max(100000) }))
    .max(100),
});

router.put("/leads/:id/crew-hours", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const leadId = parseInt(req.params.id);
    if (!Number.isInteger(leadId)) return void res.status(400).json({ error: "Invalid lead id" });

    const parsed = CrewHoursBody.safeParse(req.body ?? {});
    if (!parsed.success) return void res.status(400).json({ error: "Invalid crew hours payload" });

    const [lead] = await db
      .select({ id: leadsTable.id })
      .from(leadsTable)
      .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)));
    if (!lead) return void res.status(404).json({ error: "Lead not found" });

    const round2 = (n: number) => Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
    for (const entry of parsed.data.entries) {
      await db
        .update(leadAssignmentsTable)
        .set({ plannedHours: round2(entry.plannedHours).toFixed(2), updatedAt: new Date() })
        .where(and(
          eq(leadAssignmentsTable.companyId, companyId),
          eq(leadAssignmentsTable.leadId, leadId),
          eq(leadAssignmentsTable.workerId, entry.workerId),
        ));
    }

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to save crew hours" });
  }
});

router.put("/leads/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    // UpdateLeadBody does not include `assignedWorkerId`, so the schema
    // validation also strips it — assignment is owned exclusively by the
    // dedicated PUT /leads/:id/assign endpoint and must never be mass-
    // assigned through the generic update endpoint.
    const parsed = validateBody(req, res, UpdateLeadBody);
    if (!parsed) return;

    // Defensive bounds on worker payout: zod schema allows any number, but
    // negatives or absurd amounts should never be persisted. Cap at a
    // generous $1M to catch finger-fumbles without restricting legitimate
    // high-value jobs.
    if (parsed.payout !== undefined && parsed.payout !== null) {
      if (!Number.isFinite(parsed.payout) || parsed.payout < 0 || parsed.payout > 1_000_000) {
        return void res.status(400).json({ error: "payout must be between 0 and 1,000,000" });
      }
    }

    const leadIdParam = parseInt(req.params.id);

    // Block edits on already-superseded (auto-archived) leads. Letting
    // them through would create surprising behavior: e.g. flipping a
    // superseded "new" lead to "scheduled" would still leave it hidden
    // from the pipeline (the GET filter only checks supersede), so the
    // user would think their save failed; meanwhile the supersede pass
    // would trigger AGAIN and could mark the previously-winning lead
    // superseded by this one, building an archival chain. Reactivation
    // requires explicit clearance via a future restore endpoint (see
    // follow-up #139), not silent recovery through a stage edit.
    {
      const [existing] = await db
        .select({ supersededByLeadId: leadsTable.supersededByLeadId, convertedToClientId: leadsTable.convertedToClientId })
        .from(leadsTable)
        .where(and(eq(leadsTable.id, leadIdParam), eq(leadsTable.companyId, companyId)));
      if (existing && existing.supersededByLeadId != null) {
        return void res.status(409).json({
          error: "This lead has been auto-archived because a newer lead for the same client took over. Restore it first before editing.",
          supersededByLeadId: existing.supersededByLeadId,
        });
      }
      if (parsed.stage === "completed" && existing && !existing.convertedToClientId) {
        return void res.status(400).json({ error: "Use the convert endpoint to move a lead to Completed. This creates a client automatically." });
      }
    }

    const leadId = leadIdParam;
    const body = {
      ...parsed,
      projectedStartDate: parsed.projectedStartDate === "" ? null : parsed.projectedStartDate,
      // Drizzle's decimal column type expects a string at write time; the
      // OpenAPI schema exposes payout as a number, so coerce here. A direct
      // key (not a conditional spread) is required so the resulting type is
      // string|null rather than a union that still includes number.
      payout: parsed.payout != null ? String(parsed.payout) : parsed.payout,
    };

    // Side-effects of a "new/completed → scheduled" transition (schedule
    // entry, client backfill, job creation, estimate approval, AND the
    // final lead update itself) must commit atomically. Otherwise an
    // error halfway through can leave the lead still "new" while a job
    // already exists, or a job missing while the lead claims to be
    // scheduled — exactly the orphan/duplicate state we just spent a
    // task healing. External-service side effects (Drive folder + quote
    // PDF upload) are deferred until AFTER the transaction commits so
    // they cannot roll back the database, and never run for a no-op
    // transition (e.g. PUT with stage already "scheduled").
    const postCommitHolder: { fn: (() => void) | null } = { fn: null };

    // Stamped only when this request ACTUALLY moves the lead new → rtp
    // (not on an idempotent re-PUT of an already-rtp lead), so the RTP
    // urgency timer starts at the real moment of entry.
    let stampRtpEntry = false;

    const [lead] = await db.transaction(async (tx) => {
      // Both the "rtp" and "scheduled" transitions create the client +
      // job. RTP entry (new → rtp) creates the job WITHOUT a date so the
      // checklist has somewhere to live; scheduling (new/rtp → scheduled)
      // additionally stamps the start date and a schedule entry. The whole
      // block is shared so a lead manually advanced into RTP and one that
      // was signed into RTP end up with an identical job row.
      if (body.stage === "scheduled" || body.stage === "rtp") {
        // Lock the lead row for the duration of the transition. Without
        // FOR UPDATE, two concurrent PUT /leads/:id?stage=scheduled
        // requests can both observe stage !== "scheduled", race past the
        // gate, and create duplicate jobs / schedule entries before
        // either commits. With the row lock, the second transaction
        // blocks until the first commits, then re-reads the now-
        // "scheduled" row and falls through the gate as a no-op.
        const [existing] = await tx
          .select()
          .from(leadsTable)
          .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)))
          .for("update");
        const isRtpTransition = body.stage === "rtp";
        // RTP jobs are intentionally undated — scheduling happens later from
        // the RTP page, which is what stamps the start date.
        const scheduledDate = isRtpTransition
          ? null
          : body.projectedStartDate || existing?.projectedStartDate;
        // Forward-only gate. RTP entry only runs from "new"; the scheduled
        // transition runs from anything that isn't already scheduled
        // (covering both new → scheduled and rtp → scheduled). This makes a
        // repeated PUT a no-op and never re-creates a job.
        const shouldRunTransition =
          !!existing &&
          (isRtpTransition ? existing.stage === "new" : existing.stage !== "scheduled");
        if (shouldRunTransition) {
          if (isRtpTransition) stampRtpEntry = true;
          const jobTitle = `${existing.projectType || "Project"} - ${existing.firstName} ${existing.lastName}`;

          if (scheduledDate) {
            await tx.insert(scheduleTable).values({
              title: jobTitle,
              date: scheduledDate,
              notes: `Lead: ${existing.firstName} ${existing.lastName}${existing.company ? ` (${existing.company})` : ""}`,
              type: "job",
              companyId,
            });
          }

          let clientId = existing.convertedToClientId;
          if (!clientId) {
            // Take a transaction-scoped advisory lock keyed by the same
            // identity fields the dedup logic matches on, so a second
            // concurrent lead-conversion request for the same person waits
            // for this transaction to commit before running its own
            // existence check. Without this, two concurrent stage→scheduled
            // transitions can both miss each other's pending INSERT under
            // READ COMMITTED and each create a brand-new client row.
            await acquireClientDedupLock(tx, companyId, existing.firstName, existing.lastName, existing.phone, existing.email);
            clientId = await findExistingClient(existing.firstName, existing.lastName, existing.phone, existing.email, companyId, tx);
          }
          if (!clientId) {
            const portalToken = randomBytes(16).toString("hex");
            const [client] = await tx.insert(clientsTable).values({
              firstName: existing.firstName,
              lastName: existing.lastName,
              company: existing.company,
              email: existing.email,
              phone: existing.phone,
              address: existing.address,
              notes: existing.notes,
              status: "active",
              portalToken,
              companyId,
            }).returning();
            clientId = client.id;
          }
          if (clientId !== existing.convertedToClientId) {
            await tx.update(leadsTable).set({ convertedToClientId: clientId }).where(eq(leadsTable.id, leadId));
          }

          const estValue = parseFloat(existing.estimatedValue?.replace(/[^0-9.]/g, "") || "0");
          const jobDescription = [existing.projectType, existing.notes].filter(Boolean).join(" — ") || undefined;

          // Reuse the most recent open job for this client instead of
          // creating a fresh row every time a lead transitions to
          // "scheduled". A client can legitimately accumulate multiple
          // leads (re-quotes, repeat work, customer-portal resubmits),
          // and prior to this guard each transition would insert another
          // jobs row pointing at the same client — surfacing as duplicate
          // cards on the Jobs page. Only "completed" / "cancelled" jobs
          // are excluded; anything still actionable (pending / scheduled
          // / in_progress / active) is treated as the live job for the
          // client and updated in place.
          if (clientId) {
            const [existingOpenJob] = await tx
              .select({ id: jobsTable.id, startDate: jobsTable.startDate })
              .from(jobsTable)
              .where(and(
                eq(jobsTable.clientId, clientId),
                eq(jobsTable.companyId, companyId),
                sql`${jobsTable.status} NOT IN ('completed', 'cancelled')`,
              ))
              .orderBy(desc(jobsTable.createdAt), desc(jobsTable.id))
              .limit(1);

            if (existingOpenJob) {
              const updates: Record<string, unknown> = {
                status: "scheduled",
                updatedAt: new Date(),
              };
              if (scheduledDate && !existingOpenJob.startDate) {
                updates["startDate"] = scheduledDate;
              }
              await tx.update(jobsTable).set(updates).where(eq(jobsTable.id, existingOpenJob.id));
            } else {
              await tx.insert(jobsTable).values({
                title: jobTitle,
                clientId,
                jobType: existing.projectType || "concrete",
                status: "scheduled",
                description: jobDescription,
                address: existing.address || undefined,
                startDate: scheduledDate || undefined,
                totalValue: estValue > 0 ? String(estValue) : undefined,
                notes: `Auto-created from lead pipeline. Lead: ${existing.firstName} ${existing.lastName}`,
                companyId,
              });
            }
          }

          if (clientId) {
            await tx.update(estimatesTable)
              .set({ status: "approved" })
              .where(eq(estimatesTable.clientId, clientId));
          }

          // Capture the values needed for the post-commit Drive uploads.
          // These only fire if the transaction below commits successfully.
          const rccNumber = existing.rccNumber ?? null;
          const driveClientId = clientId;
          postCommitHolder.fn = () => {
            getJobFolderId(companyId, rccNumber, jobTitle).catch((err) => {
              console.error("Drive folder creation on schedule failed:", err);
            });
            if (driveClientId) {
              uploadQuotePdfToDrive(driveClientId, existing.rccNumber, jobTitle).catch((err) => {
                console.error("Quote PDF upload failed:", err);
              });
            }
          };
        }
      }

      // Mirror the convert endpoint's draft-invoice creation here, since
      // the frontend uses PUT (not /convert) once the lead is already
      // converted to a client. The shared helper does the SELECT ... FOR
      // UPDATE on the lead, the dup-invoice guard, and the insert.
      if (body.stage === "completed") {
        const completedLead = await createDraftInvoiceForCompletedLead(tx, companyId, leadId);
        // Mirror the worker-portal "Mark Complete" notification so the
        // office gets the same "ready for invoicing" alert when an admin
        // drags a card to Completed on the pipeline. Skipped when the
        // helper short-circuited because the lead had no
        // convertedToClientId (nothing to invoice against).
        if (!completedLead.skipped) {
          const [leadForLabel] = await tx
            .select({
              firstName: leadsTable.firstName,
              lastName: leadsTable.lastName,
              rccNumber: leadsTable.rccNumber,
            })
            .from(leadsTable)
            .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)));
          const customerName = `${leadForLabel?.firstName ?? ""} ${leadForLabel?.lastName ?? ""}`.trim();
          const label = leadForLabel?.rccNumber
            ? `#${leadForLabel.rccNumber}`
            : customerName || `Lead #${leadId}`;
          await tx.insert(notificationsTable).values({
            companyId,
            type: "lead_ready_for_invoicing",
            title: "Job ready for invoicing",
            message: `${label} was marked complete. Time to send the invoice.`,
            relatedType: "lead",
            relatedId: leadId,
          });
        }
      }

      const updated = await tx
        .update(leadsTable)
        .set({
          ...body,
          ...(stampRtpEntry ? { rtpEnteredAt: new Date() } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)))
        .returning();

      // Backfill the linked client's contact info from the lead edit. The
      // client row is created when a lead first transitions to scheduled,
      // snapshotting whatever email/phone the lead had at that moment.
      // If those fields were blank then and the user later fills them in
      // via the lead Edit dialog, sending an invoice/quote still failed
      // with "no email on file" because the client row was never
      // refreshed. Only fill fields that are currently NULL/empty on the
      // client so we never clobber a deliberately-different value an admin
      // set directly on the Clients page.
      if (updated[0]?.convertedToClientId) {
        const linkedClientId = updated[0].convertedToClientId;
        const newEmail = typeof body.email === "string" ? body.email.trim() : "";
        const newPhone = typeof body.phone === "string" ? body.phone.trim() : "";
        const setEmail = newEmail.length > 0;
        const setPhone = newPhone.length > 0;
        if (setEmail || setPhone) {
          // Per-column CASE so each field is only overwritten when that
          // specific column is currently NULL/empty. A single OR-gated
          // WHERE would otherwise let an update meant for the empty
          // column also clobber the populated one in the same row.
          const updates: Record<string, unknown> = { updatedAt: new Date() };
          if (setEmail) {
            updates["email"] = sql`CASE WHEN ${clientsTable.email} IS NULL OR ${clientsTable.email} = '' THEN ${newEmail} ELSE ${clientsTable.email} END`;
          }
          if (setPhone) {
            updates["phone"] = sql`CASE WHEN ${clientsTable.phone} IS NULL OR ${clientsTable.phone} = '' THEN ${newPhone} ELSE ${clientsTable.phone} END`;
          }
          await tx
            .update(clientsTable)
            .set(updates)
            .where(and(
              eq(clientsTable.id, linkedClientId),
              eq(clientsTable.companyId, companyId),
            ));
        }
      }

      // After a stage change (especially → "scheduled" or → "completed"),
      // re-run the supersede pass so older "new" leads for this same
      // client get auto-archived. Without this, transitioning a card
      // from New → Scheduled would leave any sibling re-quote cards
      // sitting in the New column forever.
      if (updated[0]) {
        try {
          await supersedeCompetingLeadsOnInsert(tx, companyId, updated[0]);
        } catch (err) {
          console.error("[Leads] supersede on update failed (non-fatal):", err);
        }
      }

      return updated;
    });

    if (!lead) return void res.status(404).json({ error: "Lead not found" });

    // Transaction committed — safe to fire external side effects.
    if (postCommitHolder.fn) postCommitHolder.fn();

    const assignmentsMap = await getLeadAssignmentsMap([lead.id], companyId);
    res.json(formatLead(lead, assignmentsMap.get(lead.id) ?? []));
  } catch (err) {
    if (isInvoiceNumberConflict(err)) {
      return void res.status(409).json({ error: "Invoice number was just taken by another request. Please retry." });
    }
    console.error(err);
    res.status(500).json({ error: "Failed to update lead" });
  }
});

router.put("/leads/:id/assign", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const leadId = parseInt(req.params.id);
    if (Number.isNaN(leadId)) return void res.status(400).json({ error: "Invalid lead id" });

    const parsed = validateBody(req, res, AssignLeadInput);
    if (!parsed) return;
    const { workerIds, primaryWorkerId } = normalizeAssignBody(parsed);

    // Must be a real lead in this company, in the scheduled stage. The UI
    // only exposes assignment on scheduled-lead cards, and assigning to a
    // new/completed lead would be confusing.
    const [existing] = await db
      .select({
        id: leadsTable.id,
        stage: leadsTable.stage,
        archivedAt: leadsTable.archivedAt,
      })
      .from(leadsTable)
      .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)));
    if (!existing) return void res.status(404).json({ error: "Lead not found" });
    if (existing.stage !== "scheduled") {
      return void res.status(400).json({ error: "Only scheduled leads can be assigned to an employee" });
    }
    if (existing.archivedAt != null) {
      return void res.status(400).json({ error: "Archived leads cannot be assigned to an employee" });
    }

    if (workerIds.length > 0) {
      const found = await db
        .select({ id: workersTable.id })
        .from(workersTable)
        .where(and(
          inArray(workersTable.id, workerIds),
          eq(workersTable.companyId, companyId),
          eq(workersTable.status, "active"),
        ));
      if (found.length !== workerIds.length) {
        return void res.status(400).json({ error: "One or more workers not found in this company or are inactive" });
      }
    }

    const updated = await db.transaction(async (tx) => {
      await lockLeadForAssignment(tx, companyId, leadId);

      // Snapshot the previous crew BEFORE setLeadAssignments rewrites the
      // join rows so we can diff added vs removed workers and emit one
      // notification per change. See task #262 — co-assigned crew were
      // previously invisible to the affected workers.
      const before = await tx
        .select({ workerId: leadAssignmentsTable.workerId })
        .from(leadAssignmentsTable)
        .where(and(
          eq(leadAssignmentsTable.companyId, companyId),
          eq(leadAssignmentsTable.leadId, leadId),
        ));
      const prevIds = new Set(before.map((r) => r.workerId));

      await setLeadAssignments(tx, companyId, leadId, workerIds, primaryWorkerId);

      const newSet = new Set(workerIds);
      const addedIds = workerIds.filter((id) => !prevIds.has(id));
      const removedIds = before.map((r) => r.workerId).filter((id) => !newSet.has(id));

      const [row] = await tx
        .select()
        .from(leadsTable)
        .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)));

      // Build a "RCC #X" / "Customer Name" / "Lead #N" label matching the
      // worker-portal complete notification so crew see the same shorthand
      // across the app.
      const customerName = `${row?.firstName ?? ""} ${row?.lastName ?? ""}`.trim();
      const label = row?.rccNumber
        ? `#${row.rccNumber}`
        : customerName || `Lead #${leadId}`;

      const rows: Array<typeof notificationsTable.$inferInsert> = [];
      for (const workerId of addedIds) {
        rows.push({
          companyId,
          workerId,
          type: "lead_assigned",
          title: "You were assigned to a job",
          message: `You're on the crew for ${label}.`,
          relatedType: "lead",
          relatedId: leadId,
        });
      }
      for (const workerId of removedIds) {
        rows.push({
          companyId,
          workerId,
          type: "lead_unassigned",
          title: "You were removed from a job",
          message: `You're no longer on the crew for ${label}.`,
          relatedType: "lead",
          relatedId: leadId,
        });
      }
      if (rows.length > 0) {
        await tx.insert(notificationsTable).values(rows);
      }

      return row;
    });
    if (!updated) return void res.status(404).json({ error: "Lead not found" });

    const assignmentsMap = await getLeadAssignmentsMap([leadId], companyId);
    res.json(formatLead(updated, assignmentsMap.get(leadId) ?? []));
  } catch (err) {
    console.error("Assign lead failed:", err);
    res.status(500).json({ error: "Failed to assign lead" });
  }
});

// Restore an auto-archived (superseded) lead so it reappears in the
// pipeline. The supersede mechanism (see lib/dedup.ts) marks an older
// lead by setting `supersededByLeadId` + `supersededAt`; this endpoint
// clears both columns. Useful when the office actually wanted both
// leads, or when the "winning" lead was deleted manually and the
// archived one should resurface.
//
// Idempotent: restoring a lead that isn't superseded is a no-op and
// still returns the formatted lead, so the UI doesn't have to special-
// case stale state. The PUT /leads/:id editor block (which 409s on
// superseded leads) intentionally points users at this endpoint, so
// the response shape must mirror the regular formatLead output.
router.post("/leads/:id/restore", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    if (!validateBody(req, res, EmptyBody)) return;

    const leadId = parseInt(req.params.id);
    if (!Number.isInteger(leadId) || leadId <= 0) {
      return void res.status(400).json({ error: "Invalid lead id" });
    }

    // Tenant-scoped existence check first so we return 404 (not a silent
    // no-op) if the caller tries to restore a lead that doesn't belong
    // to their company.
    const [existing] = await db
      .select()
      .from(leadsTable)
      .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)));
    if (!existing) return void res.status(404).json({ error: "Lead not found" });

    if (existing.supersededByLeadId == null && existing.supersededAt == null) {
      // Already active — return as-is so the call is idempotent.
      const assignmentsMap = await getLeadAssignmentsMap([existing.id], companyId);
      return void res.json(formatLead(existing, assignmentsMap.get(existing.id) ?? []));
    }

    const [restored] = await db
      .update(leadsTable)
      .set({ supersededByLeadId: null, supersededAt: null, updatedAt: new Date() })
      .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)))
      .returning();
    if (!restored) return void res.status(404).json({ error: "Lead not found" });

    const assignmentsMap = await getLeadAssignmentsMap([restored.id], companyId);
    res.json(formatLead(restored, assignmentsMap.get(restored.id) ?? []));
  } catch (err) {
    console.error("Restore lead failed:", err);
    res.status(500).json({ error: "Failed to restore lead" });
  }
});

router.delete("/leads/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const leadId = parseInt(req.params.id);
    const [lead] = await db.select().from(leadsTable)
      .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)));
    if (!lead) return void res.status(204).send();

    // Record the deletion as a tombstone BEFORE removing the row, in one
    // transaction, so the startup repair sweeps (orphaned-estimate backfill,
    // admin orphan repairs) know this lead was deleted on purpose and never
    // recreate it from its still-existing quote(s).
    await db.transaction(async (tx) => {
      await recordLeadDeletionTombstone(lead, tx);
      await tx.delete(leadsTable).where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)));
    });
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete lead" });
  }
});
router.post("/leads/dedup", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    if (!validateBody(req, res, EmptyBody)) return;

    const result = await deduplicateAll(companyId);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Dedup failed" });
  }
});

router.post("/leads/from-quote", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const parsed = validateBody(req, res, LeadsFromQuoteBody);
    if (!parsed) return;
    const { firstName, lastName, email, phone, address, projectType, estimatedValue, notes, clientId, rccNumber } = parsed;

    // When the create-quote form replays its UUID after a double-click /
    // network retry, the lead row already exists — return it instead of
    // inserting a second one. Checked before the rccNumber lookup so
    // legacy callers without keys still hit the existing dedup path.
    const idempotencyKey = readIdempotencyKey(req);
    if (idempotencyKey) {
      const [existing] = await db.select().from(leadsTable).where(and(
        eq(leadsTable.companyId, companyId),
        eq(leadsTable.idempotencyKey, idempotencyKey),
      ));
      if (existing) {
        const assignmentsMap = await getLeadAssignmentsMap([existing.id], companyId);
        return void res.status(201).json(formatLead(existing, assignmentsMap.get(existing.id) ?? []));
      }
    }

    if (rccNumber) {
      const [existing] = await db.select().from(leadsTable).where(and(eq(leadsTable.rccNumber, rccNumber), eq(leadsTable.companyId, companyId)));
      if (existing) {
        const assignmentsMap = await getLeadAssignmentsMap([existing.id], companyId);
        return void res.status(201).json(formatLead(existing, assignmentsMap.get(existing.id) ?? []));
      }
    }

    // When the caller supplies an `rccNumber` it has identified this as a
    // specific quote/engagement. The rccNumber-based idempotency check
    // above has already proven no lead exists for THIS quote, so any
    // contact-info match found below would be a DIFFERENT engagement for
    // the same customer (e.g. a repeat client whose previous job is
    // already scheduled). Reusing that older lead here would make the
    // freshly-published quote silently vanish from the Lead Pipeline —
    // which is exactly the symptom the user reported. Skip the contact
    // dedup in that case and let a fresh lead be created. The
    // contact-based dedup is still used for legacy / non-quote callers
    // (no rccNumber).
    if (!rccNumber) {
      const existingLeadId = await findExistingLead(firstName || "Client", lastName || ".", phone, email, companyId);
      if (existingLeadId) {
        const [existing] = await db.select().from(leadsTable).where(eq(leadsTable.id, existingLeadId));
        if (existing) {
          const assignmentsMap = await getLeadAssignmentsMap([existing.id], companyId);
          return void res.status(201).json(formatLead(existing, assignmentsMap.get(existing.id) ?? []));
        }
      }
    }

    let result: typeof leadsTable.$inferSelect;
    try {
      result = await db.transaction(async (tx) => {
        const [lead] = await tx.insert(leadsTable).values({
          firstName: firstName || "Client",
          lastName: lastName || ".",
          email: email || "",
          phone: phone || "",
          address: address || "",
          source: "Quote",
          stage: "new",
          projectType: projectType || "Quote",
          estimatedValue: estimatedValue || "0",
          notes: notes || "",
          rccNumber: rccNumber || null,
          convertedToClientId: clientId || null,
          companyId,
          idempotencyKey: idempotencyKey ?? null,
        }).returning();

        // Same supersede pass as POST /leads — without this, a customer
        // re-submitting a quote whose original lead is already scheduled
        // would clutter the pipeline with a "new" duplicate.
        try {
          await supersedeCompetingLeadsOnInsert(tx, companyId, lead);
        } catch (err) {
          console.error("[Leads] supersede on from-quote insert failed (non-fatal):", err);
        }
        const [refreshed] = await tx.select().from(leadsTable).where(eq(leadsTable.id, lead.id));
        return refreshed ?? lead;
      });
    } catch (err) {
      if (idempotencyKey && isIdempotencyKeyConflict(err)) {
        const [existing] = await db.select().from(leadsTable).where(and(
          eq(leadsTable.companyId, companyId),
          eq(leadsTable.idempotencyKey, idempotencyKey),
        ));
        if (existing) {
          const assignmentsMap = await getLeadAssignmentsMap([existing.id], companyId);
          return void res.status(201).json(formatLead(existing, assignmentsMap.get(existing.id) ?? []));
        }
      }
      throw err;
    }

    const assignmentsMap = await getLeadAssignmentsMap([result.id], companyId);
    res.status(201).json(formatLead(result, assignmentsMap.get(result.id) ?? []));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create lead from quote" });
  }
});

router.post("/leads/:id/convert", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    if (!validateBody(req, res, ConvertLeadBody)) return;

    const leadId = parseInt(req.params.id);

    const result = await db.transaction(async (tx) => {
      const [lead] = await tx.select().from(leadsTable).where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)));
      if (!lead) throw Object.assign(new Error("Lead not found"), { status: 404 });

      let clientId = lead.convertedToClientId;

      if (!clientId) {
        // Take a transaction-scoped advisory lock keyed by the same
        // identity fields the dedup logic matches on, so a second
        // concurrent POST /leads/:id/convert request for the same person
        // waits for this transaction to commit before running its own
        // existence check. Without this, two concurrent conversions can
        // both miss each other's pending INSERT under READ COMMITTED and
        // each create a brand-new client row.
        await acquireClientDedupLock(tx, companyId, lead.firstName, lead.lastName, lead.phone, lead.email);
        clientId = await findExistingClient(lead.firstName, lead.lastName, lead.phone, lead.email, companyId, tx);
      }

      if (!clientId) {
        const portalToken = randomBytes(16).toString("hex");
        const [client] = await tx.insert(clientsTable).values({
          firstName: lead.firstName,
          lastName: lead.lastName,
          company: lead.company,
          email: lead.email,
          phone: lead.phone,
          address: lead.address,
          notes: lead.notes,
          status: "active",
          portalToken,
          companyId,
        }).returning();
        clientId = client.id;
      }

      if (clientId !== lead.convertedToClientId) {
        await tx.update(leadsTable).set({ convertedToClientId: clientId }).where(eq(leadsTable.id, leadId));
      }

      // Shared helper: SELECT ... FOR UPDATE the lead, dup-check, and
      // insert the draft invoice. Convert always reaches here with a
      // freshly-set `convertedToClientId`, so the dup-check is a no-op in
      // practice — but using the shared path keeps the three completion
      // routes byte-identical.
      const completedLead = await createDraftInvoiceForCompletedLead(tx, companyId, leadId);
      const invoiceId = completedLead.invoiceId;

      // Mirror the worker-portal + admin-PUT "Mark Complete" notification
      // so the office gets a "ready for invoicing" alert from this entry
      // point too. Skipped when the helper short-circuited (no client to
      // invoice against).
      if (!completedLead.skipped) {
        const customerName = `${lead.firstName ?? ""} ${lead.lastName ?? ""}`.trim();
        const label = lead.rccNumber
          ? `#${lead.rccNumber}`
          : customerName || `Lead #${leadId}`;
        await tx.insert(notificationsTable).values({
          companyId,
          type: "lead_ready_for_invoicing",
          title: "Job ready for invoicing",
          message: `${label} was marked complete. Time to send the invoice.`,
          relatedType: "lead",
          relatedId: leadId,
        });
      }

      // Estimate status bookkeeping: any estimate linked to the freshly
      // converted client is marked approved. The helper doesn't do this
      // since the PUT-completed and worker-portal paths don't change
      // estimate status when a lead is dragged to Completed.
      await tx.update(estimatesTable)
        .set({ status: "approved" })
        .where(eq(estimatesTable.clientId, clientId));

      const leadJobTitle = `${lead.projectType || "Project"} - ${lead.firstName} ${lead.lastName}`;
      const existingJobs = await tx.select().from(jobsTable).where(eq(jobsTable.clientId, clientId));
      const leadJob = existingJobs.find(j => j.title === leadJobTitle);
      if (leadJob) {
        await tx.update(invoicesTable).set({ jobId: null }).where(eq(invoicesTable.jobId, leadJob.id));
        await tx.update(scheduleTable).set({ jobId: null }).where(eq(scheduleTable.jobId, leadJob.id));
        await tx.delete(jobsTable).where(eq(jobsTable.id, leadJob.id));
      }

      await tx.delete(leadsTable).where(eq(leadsTable.id, leadId));

      return { clientId, invoiceId };
    });

    res.json({ ...result, message: "Lead completed — invoice created" });
  } catch (err: any) {
    if (isInvoiceNumberConflict(err)) {
      return void res.status(409).json({ error: "Invoice number was just taken by another request. Please retry." });
    }
    console.error(err);
    if (err.status) return void res.status(err.status).json({ error: err.message });
    res.status(500).json({ error: "Failed to convert lead" });
  }
});

function escapeHtml(s: string) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function reminderEmail(opts: { firstName: string; companyName: string }) {
  const firstName = escapeHtml(opts.firstName);
  const safeCompany = escapeHtml(opts.companyName);
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 0">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.1)">
        <tr><td style="background:#5C1A0B;padding:24px 32px">
          <h1 style="margin:0;color:#fff;font-size:22px;font-weight:700">${safeCompany}</h1>
          <p style="margin:4px 0 0;color:rgba(255,255,255,.85);font-size:14px">Quote Follow-Up</p>
        </td></tr>
        <tr><td style="padding:32px">
          <p style="margin:0 0 8px;color:#555;font-size:15px">Hi ${firstName},</p>
          <p style="margin:0 0 16px;color:#555;font-size:15px">Thank you for your interest in ${safeCompany}! We wanted to follow up on the quote we provided and see if you'd like to move forward.</p>
          <p style="margin:0 0 16px;color:#555;font-size:15px">If you have any questions about the scope of work, pricing, or timeline, we're happy to go over everything with you. We want to make sure you feel confident before getting started.</p>
          <p style="margin:0 0 16px;color:#555;font-size:15px">Just reply to this email or give us a call and we'll take care of the rest.</p>
          <p style="margin:0 0 0;color:#555;font-size:15px">Looking forward to hearing from you!</p>
          <p style="margin:24px 0 0;color:#1a1a1a;font-size:15px;font-weight:600">— The ${safeCompany} Team</p>
        </td></tr>
        <tr><td style="padding:20px 32px;background:#f9f9f9;border-top:1px solid #eee">
          <p style="margin:0;color:#999;font-size:12px;text-align:center">${safeCompany} · This is an automated message.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

// Automatic follow-up sweep: email every lead that is still sitting in the
// "New Lead" stage two days after it was created — i.e. the quote hasn't
// been signed yet (signing auto-advances the lead to RTP, taking it out of
// "new"). Called daily by the scheduler across ALL companies.
//
// A lead qualifies when:
//   - stage is "new" and it hasn't been superseded by a re-quote
//   - it was created more than FOLLOW_UP_DELAY_MS ago
//   - the automatic nudge itself hasn't fired yet (autoFollowUpSentAt is
//     null). Manual "Send Reminder" is treated as the original quote going
//     out, so it does NOT block the automatic nudge — only the automatic
//     send stamps autoFollowUpSentAt, and it fires at most once per lead.
export const FOLLOW_UP_DELAY_MS = 2 * 24 * 60 * 60 * 1000;

export async function sendAutoLeadFollowUps(): Promise<{ sent: number; failed: number; considered: number }> {
  const cutoff = new Date(Date.now() - FOLLOW_UP_DELAY_MS);

  const dueLeads = await db
    .select()
    .from(leadsTable)
    .where(and(
      eq(leadsTable.stage, "new"),
      isNull(leadsTable.supersededByLeadId),
      isNull(leadsTable.autoFollowUpSentAt),
      lt(leadsTable.createdAt, cutoff),
    ));

  let sent = 0;
  let failed = 0;
  for (const lead of dueLeads) {
    const email = (lead.email ?? "").trim();
    if (!email) continue;
    try {
      // Sweep runs across ALL companies — brand each nudge per lead owner.
      const identity = await getCompanyIdentity(lead.companyId);
      await sendOutlookEmail({
        to: email,
        subject: `${identity.name} — Following Up on Your Quote`,
        html: reminderEmail({ firstName: lead.firstName, companyName: identity.name }),
        companyId: lead.companyId,
      });
      // Stamp AFTER a successful send so a transient mail failure retries on
      // the next daily sweep instead of silently never following up.
      await db
        .update(leadsTable)
        .set({ autoFollowUpSentAt: new Date(), lastReminderSentAt: new Date() })
        .where(eq(leadsTable.id, lead.id));
      sent++;
    } catch (err) {
      console.error(`[Leads] Auto follow-up failed for lead ${lead.id} (${email}):`, err);
      failed++;
    }
  }

  return { sent, failed, considered: dueLeads.length };
}

router.post("/leads/send-reminder", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    if (!validateBody(req, res, EmptyBody)) return;

    const newLeads = await db
      .select()
      .from(leadsTable)
      .where(and(
        eq(leadsTable.companyId, companyId),
        eq(leadsTable.stage, "new"),
        // A lead that has been superseded is no longer in the pipeline,
        // so nudging that customer would either annoy a re-quoted client
        // or duplicate a reminder the active card will send anyway.
        isNull(leadsTable.supersededByLeadId),
      ));

    const REMINDER_COOLDOWN_MS = 24 * 60 * 60 * 1000;
    const now = Date.now();

    const leadsWithEmail = newLeads
      .map((l) => ({ ...l, email: (l.email ?? "").trim() }))
      .filter((l) => l.email.length > 0);

    const eligibleLeads = leadsWithEmail.filter(
      (l) => !l.lastReminderSentAt || now - l.lastReminderSentAt.getTime() >= REMINDER_COOLDOWN_MS,
    );
    // Break out *why* a lead was skipped so the UI can show a useful
    // breakdown ("skipped 6 in cooldown, 2 missing email") instead of a
    // single ambiguous number.
    const noEmail = newLeads.length - leadsWithEmail.length;
    const cooldown = leadsWithEmail.length - eligibleLeads.length;

    let sent = 0;
    let failed = 0;
    const identity = await getCompanyIdentity(companyId);
    for (const lead of eligibleLeads) {
      try {
        await sendOutlookEmail({
          to: lead.email,
          subject: `${identity.name} — Following Up on Your Quote`,
          html: reminderEmail({ firstName: lead.firstName, companyName: identity.name }),
          companyId,
        });
        await db
          .update(leadsTable)
          .set({ lastReminderSentAt: new Date() })
          .where(eq(leadsTable.id, lead.id));
        sent++;
      } catch (err) {
        console.error(`Failed to send reminder to ${lead.email}:`, err);
        failed++;
      }
    }

    res.json({ success: true, sent, failed, cooldown, noEmail, skipped: cooldown + noEmail });
  } catch (err) {
    console.error("Send reminder error:", err);
    res.status(500).json({ error: "Failed to send reminders" });
  }
});

function formatLead(
  lead: Lead,
  assignedWorkers: Array<{ workerId: number; workerName: string | null; isPrimary: boolean }> = [],
) {
  // Drizzle returns numeric/decimal columns as strings; surface payout as
  // a number (or null) so the client doesn't have to parse it everywhere.
  const payoutNum = lead.payout != null ? Number(lead.payout) : null;
  return {
    ...lead,
    payout: payoutNum != null && Number.isFinite(payoutNum) ? payoutNum : null,
    convertedToClientId: lead.convertedToClientId ?? null,
    supersededByLeadId: lead.supersededByLeadId ?? null,
    supersededAt: lead.supersededAt instanceof Date
      ? lead.supersededAt.toISOString()
      : (lead.supersededAt ?? null),
    createdAt: lead.createdAt instanceof Date ? lead.createdAt.toISOString() : lead.createdAt,
    updatedAt: lead.updatedAt instanceof Date ? lead.updatedAt.toISOString() : lead.updatedAt,
    autoRemoveAt: lead.autoRemoveAt instanceof Date ? lead.autoRemoveAt.toISOString() : lead.autoRemoveAt,
    lastReminderSentAt: lead.lastReminderSentAt instanceof Date
      ? lead.lastReminderSentAt.toISOString()
      : (lead.lastReminderSentAt ?? null),
    assignedWorkers,
  };
}

export async function backfillCompletedLeadInvoices() {
  try {
    const completedLeads = await db.select().from(leadsTable).where(eq(leadsTable.stage, "completed"));
    if (completedLeads.length === 0) return;

    const allInvoices = await db.select().from(invoicesTable);
    let created = 0;

    for (const lead of completedLeads) {
      const clientId = lead.convertedToClientId;
      if (!clientId) continue;

      const hasInvoice = allInvoices.some(inv => inv.clientId === clientId);
      if (hasInvoice) continue;

      const existingEstimates = await db.select().from(estimatesTable).where(eq(estimatesTable.clientId, clientId));
      const estValue = parseFloat(lead.estimatedValue?.replace(/[^0-9.]/g, "") || "0");
      let invoiceLineItems: any[] = estValue > 0
        ? [{ description: lead.projectType || "Project", quantity: 1, unitPrice: estValue, total: estValue }]
        : [];
      let invoiceTotal = String(estValue);
      let invoiceTaxRate = "0";
      let invoiceTaxAmount = "0";
      let invoiceNotes = lead.notes;

      if (existingEstimates.length > 0) {
        const est = existingEstimates[0];
        const estItems = Array.isArray(est.lineItems) ? est.lineItems as any[] : [];
        if (estItems.length > 0) invoiceLineItems = estItems;
        invoiceTotal = String(est.total || estValue);
        invoiceTaxRate = String(est.taxRate || "0");
        invoiceTaxAmount = String(est.taxAmount || "0");
        if (est.notes) invoiceNotes = est.notes;
      }

      const invoiceNumber = await nextInvoiceNumber(lead.companyId);

      await db.insert(invoicesTable).values({
        invoiceNumber,
        clientId,
        companyId: lead.companyId,
        title: `${lead.projectType || "Project"} - ${lead.firstName} ${lead.lastName}`,
        status: "draft",
        subtotal: invoiceTotal,
        taxRate: invoiceTaxRate,
        taxAmount: invoiceTaxAmount,
        total: invoiceTotal,
        amountPaid: "0",
        balance: invoiceTotal,
        lineItems: invoiceLineItems,
        notes: invoiceNotes,
      });
      created++;
    }

    if (created > 0) {
      console.log(`[Backfill] Created ${created} invoices for completed leads that were missing them`);
    }
  } catch (err) {
    console.error("[Backfill] Failed to backfill completed lead invoices:", err);
  }
}

export async function backfillLeadJobs() {
  try {
    const scheduledLeads = await db.select().from(leadsTable).where(
      inArray(leadsTable.stage, ["scheduled", "completed"])
    );

    if (scheduledLeads.length === 0) return;

    const allJobs = await db.select().from(jobsTable);
    const allScheduleEntries = await db.select().from(scheduleTable);

    let jobsCreated = 0;
    let scheduleCreated = 0;

    for (const lead of scheduledLeads) {
      const clientId = lead.convertedToClientId;
      // Only act on leads that have already been converted to a client. We
      // intentionally do NOT auto-create or auto-link a client here at
      // startup: doing so silently "converted" leads the user had not
      // actually scheduled (e.g. test fixtures, leads that were rolled
      // back from scheduled, or leads whose conversion was deliberately
      // undone), which is exactly the surprise this task is undoing. The
      // PUT /leads/:id transition handler is the single source of truth
      // for promoting a lead into a client.
      if (!clientId) continue;

      const jobTitle = `${lead.projectType || "Project"} - ${lead.firstName} ${lead.lastName}`;
      const hasJob = allJobs.some(j => j.clientId === clientId);

      if (!hasJob) {
        const estValue = parseFloat(lead.estimatedValue?.replace(/[^0-9.]/g, "") || "0");
        const jobDesc = [lead.projectType, lead.notes].filter(Boolean).join(" — ") || undefined;
        await db.insert(jobsTable).values({
          title: jobTitle,
          clientId,
          jobType: lead.projectType || "concrete",
          status: lead.stage === "completed" ? "completed" : "scheduled",
          description: jobDesc,
          address: lead.address || undefined,
          startDate: lead.projectedStartDate || undefined,
          totalValue: estValue > 0 ? String(estValue) : undefined,
          notes: `Auto-created from lead pipeline. Lead: ${lead.firstName} ${lead.lastName}`,
          companyId: lead.companyId,
        });
        jobsCreated++;
      }

      if (lead.projectedStartDate) {
        const hasEntry = allScheduleEntries.some(e => e.title === jobTitle && e.date === lead.projectedStartDate);
        if (!hasEntry) {
          await db.insert(scheduleTable).values({
            title: jobTitle,
            date: lead.projectedStartDate,
            notes: `Lead: ${lead.firstName} ${lead.lastName}${lead.company ? ` (${lead.company})` : ""}`,
            type: "job",
            companyId: lead.companyId,
          });
          scheduleCreated++;
        }
      }
    }

    if (jobsCreated > 0 || scheduleCreated > 0) {
      console.log(`[Backfill] Created ${jobsCreated} job(s) and ${scheduleCreated} schedule entry(ies) for already-converted leads`);
    }
  } catch (err) {
    console.error("[Backfill] Failed to backfill lead jobs:", err);
  }
}

export async function backfillDriveFolders() {
  try {
    const scheduledLeads = await db.select().from(leadsTable).where(
      inArray(leadsTable.stage, ["scheduled", "completed"])
    );
    if (scheduledLeads.length === 0) return;

    let foldersCreated = 0;
    for (const lead of scheduledLeads) {
      const jobTitle = `${lead.projectType || "Project"} - ${lead.firstName} ${lead.lastName}`;
      try {
        await getJobFolderId(lead.companyId, lead.rccNumber ?? null, jobTitle);
        foldersCreated++;
      } catch (err) {
        console.error(`[Backfill] Drive folder failed for lead ${lead.id}:`, err);
      }
    }
    console.log(`[Backfill] Ensured ${foldersCreated} Drive folders for scheduled/completed leads`);
  } catch (err) {
    console.error("[Backfill] Failed to backfill Drive folders:", err);
  }
}

export async function backfillLeadRccNumbers() {
  try {
    const leads = await db.select().from(leadsTable).where(sql`${leadsTable.rccNumber} IS NULL`);
    if (leads.length === 0) return;
    let updated = 0;
    for (const lead of leads) {
      if (!lead.convertedToClientId) continue;
      const [estimate] = await db
        .select({ estimateNumber: estimatesTable.estimateNumber })
        .from(estimatesTable)
        .where(eq(estimatesTable.clientId, lead.convertedToClientId))
        .limit(1);
      if (estimate?.estimateNumber) {
        await db.update(leadsTable).set({ rccNumber: estimate.estimateNumber }).where(eq(leadsTable.id, lead.id));
        updated++;
      }
    }
    console.log(`[Backfill] Updated ${updated} leads with RCC numbers`);
  } catch (err) {
    console.error("[Backfill] Failed to backfill lead RCC numbers:", err);
  }
}

export async function backfillQuotePdfs() {
  try {
    const scheduledLeads = await db.select().from(leadsTable).where(
      inArray(leadsTable.stage, ["scheduled", "completed"])
    );
    if (scheduledLeads.length === 0) return;

    let processed = 0;
    let cleaned = 0;
    for (const lead of scheduledLeads) {
      const clientId = lead.convertedToClientId;
      if (!clientId) continue;
      const jobTitle = `${lead.projectType || "Project"} - ${lead.firstName} ${lead.lastName}`;
      try {
        // First, clean up any pre-existing duplicate quote PDFs in this folder
        const [job] = await db
          .select({ id: jobsTable.id })
          .from(jobsTable)
          .where(eq(jobsTable.clientId, clientId))
          .orderBy(desc(jobsTable.id));
        if (job) {
          cleaned += await cleanupDuplicateQuotePdfs(lead.companyId, lead.rccNumber ?? null, jobTitle, job.id);
        }

        // Then upload (idempotent — will skip if a quote PDF is already present)
        await uploadQuotePdfToDrive(clientId, lead.rccNumber ?? null, jobTitle);
        processed++;
      } catch (err) {
        console.error(`[Backfill] Quote PDF failed for lead ${lead.id}:`, err);
      }
    }
    console.log(`[Backfill] Processed ${processed} leads; removed ${cleaned} duplicate quote PDFs`);
  } catch (err) {
    console.error("[Backfill] Failed to backfill quote PDFs:", err);
  }
}

export default router;
