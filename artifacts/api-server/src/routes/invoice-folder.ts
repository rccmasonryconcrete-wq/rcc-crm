import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import {
  db,
  invoicesTable,
  jobsTable,
  clientsTable,
  estimatesTable,
  leadsTable,
  jobPhotosTable,
  jobDocumentsTable,
  jobExpensesTable,
  leadAssignmentsTable,
  workersTable,
} from "@workspace/db";
import { eq, and, desc } from "drizzle-orm";
import { paramString } from "../lib/requireString";

const router: IRouter = Router();

// Resolve the job that a draft/sent invoice points at. The invoice carries
// `jobId` once the lead is marked complete (see `completedLeadInvoice.ts`),
// and we re-use the linked job for every folder operation so photos/docs
// /expenses stay anchored to the same DB rows the job folder page reads.
async function resolveInvoiceJob(invoiceId: number, companyId: number) {
  const [row] = await db
    .select({
      invoiceId: invoicesTable.id,
      jobId: invoicesTable.jobId,
      clientId: invoicesTable.clientId,
      estimateId: invoicesTable.estimateId,
      invoiceNumber: invoicesTable.invoiceNumber,
      invoiceTitle: invoicesTable.title,
      invoiceStatus: invoicesTable.status,
      invoiceTotal: invoicesTable.total,
      invoiceBalance: invoicesTable.balance,
      invoiceCreatedAt: invoicesTable.createdAt,
      invoiceSubtotal: invoicesTable.subtotal,
      invoiceTaxRate: invoicesTable.taxRate,
      invoiceTaxAmount: invoicesTable.taxAmount,
      invoiceAmountPaid: invoicesTable.amountPaid,
      invoiceNotes: invoicesTable.notes,
      invoiceLineItems: invoicesTable.lineItems,
      invoicePaymentMilestones: invoicesTable.paymentMilestones,
    })
    .from(invoicesTable)
    .where(and(eq(invoicesTable.id, invoiceId), eq(invoicesTable.companyId, companyId)));
  return row ?? null;
}

// Mirror of `/jobs/:jobId/folder` but keyed by `invoiceId`. The handler
// resolves invoice → job, then returns the same aggregate shape the job
// folder page consumes (job summary + photos + documents + the shared
// `updatedAt` token). The page also gets the invoice header for context.
router.get("/invoices/:invoiceId/folder", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const invoiceId = parseInt(paramString(req.params.invoiceId, "invoiceId"), 10);
    if (!Number.isFinite(invoiceId) || invoiceId <= 0) {
      return void res.status(400).json({ error: "Invalid invoice id" });
    }

    const inv = await resolveInvoiceJob(invoiceId, companyId);
    if (!inv) return void res.status(404).json({ error: "Invoice not found" });

    const [client] = inv.clientId
      ? await db
          .select({
            id: clientsTable.id,
            firstName: clientsTable.firstName,
            lastName: clientsTable.lastName,
            email: clientsTable.email,
            phone: clientsTable.phone,
          })
          .from(clientsTable)
          .where(and(eq(clientsTable.id, inv.clientId), eq(clientsTable.companyId, companyId)))
      : [];

    const clientName = client
      ? `${client.firstName ?? ""} ${client.lastName ?? ""}`.trim() || null
      : null;

    // Job folder is optional — if the invoice has no linked job, the page
    // still shows the invoice header but flags that there is no folder to
    // carry data into.
    let job: {
      id: number;
      title: string;
      clientId: number;
      status: string;
      jobType: string;
      description: string | null;
      address: string | null;
      city: string | null;
      state: string | null;
      squareFootage: number | null;
      concreteDepth: number | null;
      concreteMix: string | null;
      phase: string | null;
      totalValue: number | null;
      startDate: string | null;
      endDate: string | null;
      permitCompletedAt: string | null;
      createdAt: string;
      updatedAt: string;
    } | null = null;
    let lead: {
      id: number;
      rccNumber: string | null;
      company: string | null;
      address: string | null;
      phone: string | null;
      email: string | null;
      estimatedValue: number | null;
      projectedStartDate: string | null;
    } | null = null;
    let photos: Array<{
      id: number;
      objectPath: string | null;
      driveFileId: string | null;
      caption: string | null;
      workerName: string | null;
      createdAt: string;
    }> = [];
    let documents: Array<{
      id: number;
      objectPath: string | null;
      driveFileId: string | null;
      fileName: string;
      fileType: string | null;
      category: string;
      notes: string | null;
      createdAt: string;
    }> = [];
    let expenses: Array<{
      id: number;
      workerId: number | null;
      workerName: string | null;
      category: string;
      description: string | null;
      amount: number;
      receiptObjectPath: string | null;
      receiptDriveFileId: string | null;
      date: string | null;
      notes: string | null;
      createdAt: string;
    }> = [];
    let assignedWorkers: Array<{ workerId: number; workerName: string | null; isPrimary: boolean }> = [];

    if (inv.jobId != null) {
      const [jobRow] = await db
        .select()
        .from(jobsTable)
        .where(and(eq(jobsTable.id, inv.jobId), eq(jobsTable.companyId, companyId)));
      if (jobRow) {
        job = {
          id: jobRow.id,
          title: jobRow.title,
          clientId: jobRow.clientId ?? 0,
          status: jobRow.status,
          jobType: jobRow.jobType,
          description: jobRow.description ?? null,
          address: jobRow.address ?? null,
          city: jobRow.city ?? null,
          state: jobRow.state ?? null,
          squareFootage: jobRow.squareFootage != null ? Number(jobRow.squareFootage) : null,
          concreteDepth: jobRow.concreteDepth != null ? Number(jobRow.concreteDepth) : null,
          concreteMix: jobRow.concreteMix ?? null,
          phase: jobRow.phase ?? null,
          totalValue: jobRow.totalValue != null ? Number(jobRow.totalValue) : null,
          startDate: jobRow.startDate ?? null,
          endDate: jobRow.endDate ?? null,
          permitCompletedAt:
            jobRow.permitCompletedAt instanceof Date
              ? jobRow.permitCompletedAt.toISOString()
              : (jobRow.permitCompletedAt ?? null),
          createdAt:
            jobRow.createdAt instanceof Date ? jobRow.createdAt.toISOString() : jobRow.createdAt,
          updatedAt:
            jobRow.updatedAt instanceof Date ? jobRow.updatedAt.toISOString() : jobRow.updatedAt,
        };

        // Best-effort lookup of the source lead so the folder header can
        // show the RCC# and the original lead contact info.
        if (jobRow.clientId) {
          const [leadRow] = await db
            .select()
            .from(leadsTable)
            .where(
              and(
                eq(leadsTable.convertedToClientId, jobRow.clientId),
                eq(leadsTable.companyId, companyId),
              ),
            )
            .orderBy(desc(leadsTable.updatedAt))
            .limit(1);
          if (leadRow) {
            lead = {
              id: leadRow.id,
              rccNumber: leadRow.rccNumber ?? null,
              company: leadRow.company ?? null,
              address: leadRow.address ?? null,
              phone: leadRow.phone ?? null,
              email: leadRow.email ?? null,
              estimatedValue:
                leadRow.estimatedValue != null
                  ? parseFloat(String(leadRow.estimatedValue).replace(/[^0-9.]/g, "")) || null
                  : null,
              projectedStartDate: leadRow.projectedStartDate ?? null,
            };

            // Crew assigned to the source lead — same shape the job folder
            // page consumes via getLeadAssignmentsMap. Primary is sorted
            // first so the UI can highlight it without extra work.
            const crewRows = await db
              .select({
                workerId: leadAssignmentsTable.workerId,
                workerName: workersTable.name,
                isPrimary: leadAssignmentsTable.isPrimary,
              })
              .from(leadAssignmentsTable)
              .leftJoin(workersTable, eq(workersTable.id, leadAssignmentsTable.workerId))
              .where(
                and(
                  eq(leadAssignmentsTable.companyId, companyId),
                  eq(leadAssignmentsTable.leadId, leadRow.id),
                ),
              );
            assignedWorkers = crewRows
              .map((r) => ({
                workerId: r.workerId,
                workerName: r.workerName ?? null,
                isPrimary: r.isPrimary,
              }))
              .sort((a, b) => {
                if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
                return a.workerId - b.workerId;
              });
          }
        }

        const photoRows = await db
          .select({
            id: jobPhotosTable.id,
            objectPath: jobPhotosTable.objectPath,
            driveFileId: jobPhotosTable.driveFileId,
            caption: jobPhotosTable.caption,
            workerName: workersTable.name,
            createdAt: jobPhotosTable.createdAt,
          })
          .from(jobPhotosTable)
          .leftJoin(workersTable, eq(jobPhotosTable.workerId, workersTable.id))
          .where(
            and(eq(jobPhotosTable.jobId, jobRow.id), eq(jobPhotosTable.companyId, companyId)),
          )
          .orderBy(desc(jobPhotosTable.createdAt));
        photos = photoRows.map((p) => ({
          id: p.id,
          objectPath: p.objectPath ?? null,
          driveFileId: p.driveFileId ?? null,
          caption: p.caption ?? null,
          workerName: p.workerName ?? null,
          createdAt: p.createdAt instanceof Date ? p.createdAt.toISOString() : p.createdAt,
        }));

        const docRows = await db
          .select({
            id: jobDocumentsTable.id,
            objectPath: jobDocumentsTable.objectPath,
            driveFileId: jobDocumentsTable.driveFileId,
            fileName: jobDocumentsTable.fileName,
            fileType: jobDocumentsTable.fileType,
            category: jobDocumentsTable.category,
            notes: jobDocumentsTable.notes,
            createdAt: jobDocumentsTable.createdAt,
          })
          .from(jobDocumentsTable)
          .where(
            and(
              eq(jobDocumentsTable.jobId, jobRow.id),
              eq(jobDocumentsTable.companyId, companyId),
            ),
          )
          .orderBy(desc(jobDocumentsTable.createdAt));
        const expenseRows = await db
          .select({
            id: jobExpensesTable.id,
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
          .leftJoin(workersTable, eq(workersTable.id, jobExpensesTable.workerId))
          .where(
            and(
              eq(jobExpensesTable.jobId, jobRow.id),
              eq(jobExpensesTable.companyId, companyId),
            ),
          )
          .orderBy(desc(jobExpensesTable.date));
        expenses = expenseRows.map((e) => ({
          id: e.id,
          workerId: e.workerId ?? null,
          workerName: e.workerName ?? null,
          category: e.category,
          description: e.description ?? null,
          amount: Number(e.amount),
          receiptObjectPath: e.receiptObjectPath ?? null,
          receiptDriveFileId: e.receiptDriveFileId ?? null,
          date: e.date ?? null,
          notes: e.notes ?? null,
          createdAt: e.createdAt instanceof Date ? e.createdAt.toISOString() : e.createdAt,
        }));

        documents = docRows.map((d) => ({
          id: d.id,
          objectPath: d.objectPath ?? null,
          driveFileId: d.driveFileId ?? null,
          fileName: d.fileName,
          fileType: d.fileType ?? null,
          category: d.category,
          notes: d.notes ?? null,
          createdAt: d.createdAt instanceof Date ? d.createdAt.toISOString() : d.createdAt,
        }));
      }
    }

    // Resolve the estimate independently of the linked job so the page
    // can still surface the signed quote link when an invoice was created
    // directly from a quote without a job ever being scheduled.
    let estimateId: number | null = inv.estimateId ?? null;
    if (estimateId == null && inv.clientId != null) {
      const [estRow] = await db
        .select({ id: estimatesTable.id })
        .from(estimatesTable)
        .where(and(eq(estimatesTable.clientId, inv.clientId), eq(estimatesTable.companyId, companyId)))
        .orderBy(desc(estimatesTable.updatedAt))
        .limit(1);
      estimateId = estRow?.id ?? null;
    }

    res.json({
      invoice: {
        id: inv.invoiceId,
        invoiceNumber: inv.invoiceNumber,
        title: inv.invoiceTitle,
        status: inv.invoiceStatus,
        total: inv.invoiceTotal != null ? Number(inv.invoiceTotal) : 0,
        balance: inv.invoiceBalance != null ? Number(inv.invoiceBalance) : 0,
        subtotal: inv.invoiceSubtotal != null ? Number(inv.invoiceSubtotal) : 0,
        taxRate: inv.invoiceTaxRate != null ? Number(inv.invoiceTaxRate) : 0,
        taxAmount: inv.invoiceTaxAmount != null ? Number(inv.invoiceTaxAmount) : 0,
        amountPaid: inv.invoiceAmountPaid != null ? Number(inv.invoiceAmountPaid) : 0,
        notes: inv.invoiceNotes ?? null,
        lineItems: Array.isArray(inv.invoiceLineItems) ? inv.invoiceLineItems : [],
        paymentMilestones: Array.isArray(inv.invoicePaymentMilestones)
          ? inv.invoicePaymentMilestones
          : [],
        createdAt:
          inv.invoiceCreatedAt instanceof Date
            ? inv.invoiceCreatedAt.toISOString()
            : inv.invoiceCreatedAt,
        clientId: inv.clientId,
        clientName,
        clientEmail: client?.email ?? null,
        clientPhone: client?.phone ?? null,
        jobId: inv.jobId ?? null,
      },
      job,
      lead,
      estimateId,
      photos,
      documents,
      expenses,
      assignedWorkers,
      // Optimistic-concurrency token: when a linked job exists, the
      // invoice folder shares the job's row token so writes from this
      // page and writes from the original job folder page interleave
      // correctly. When no job is linked, callers can still read the
      // header but mutating endpoints will 404.
      updatedAt: job?.updatedAt ?? null,
    });
  } catch (err) {
    console.error("Invoice folder fetch failed:", err);
    res.status(500).json({ error: "Failed to fetch invoice folder" });
  }
});

// URL-rewrite middleware that turns invoice-scoped folder mutations into
// job-scoped ones so we can reuse every existing handler (and its
// `jobs.updatedAt` optimistic-concurrency contract) without duplicating
// the upload/delete/patch logic. The middleware:
//   1. Matches `/invoices/:invoiceId/(photos|documents|expenses)(/...)?`.
//   2. Resolves the invoice's linked `jobId` for the caller's company.
//   3. Rewrites `req.url` to `/jobs/:jobId/...` and calls `next()` so the
//      existing photos/documents/expenses routers handle the request as
//      if it had been issued against the job directly.
// Mounted before the photos/documents/expenses routers in `routes/index.ts`.
export async function invoiceFolderRewriteMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const url = req.url;
  // Match e.g. "/invoices/123/photos", "/invoices/123/photos/upload",
  // "/invoices/123/photos/45", "/invoices/123/documents/upload",
  // "/invoices/123/expenses". Anything else (including "/folder") falls
  // through untouched.
  const m = /^\/invoices\/(\d+)\/(photos|documents|expenses)(\/.*)?(\?.*)?$/.exec(url);
  if (!m) return next();
  // Don't rewrite the aggregate folder fetch — that's served above.
  if (/^\/invoices\/\d+\/folder(\/|\?|$)/.test(url)) return next();

  try {
    const companyId = req.user?.companyId;
    if (!companyId) {
      res.status(401).json({ error: "No company context" });
      return;
    }
    const invoiceId = parseInt(m[1], 10);
    const sub = m[2];
    const rest = m[3] ?? "";
    const qs = m[4] ?? "";

    const [inv] = await db
      .select({ jobId: invoicesTable.jobId })
      .from(invoicesTable)
      .where(and(eq(invoicesTable.id, invoiceId), eq(invoicesTable.companyId, companyId)));
    if (!inv) {
      res.status(404).json({ error: "Invoice not found" });
      return;
    }
    if (inv.jobId == null) {
      res.status(409).json({
        error:
          "This invoice has no linked job folder yet. Mark the lead complete before uploading files here.",
      });
      return;
    }

    req.url = `/jobs/${inv.jobId}/${sub}${rest}${qs}`;
    // Express also caches the matched route on `req.originalUrl` but only
    // for logging — leave it as-is so audit trails still show the URL
    // the client requested.
    next();
  } catch (err) {
    console.error("Invoice folder rewrite failed:", err);
    res.status(500).json({ error: "Failed to route invoice folder request" });
  }
}

export default router;
