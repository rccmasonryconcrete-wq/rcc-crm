import { Router, type IRouter } from "express";
import multer from "multer";
import { db, invoicesTable, clientsTable, jobsTable, leadsTable, estimatesTable, jobDocumentsTable, companiesTable } from "@workspace/db";
import { eq, sql, and, desc, inArray, getTableColumns } from "drizzle-orm";
import { z } from "zod";
import { CreateInvoiceBody } from "@workspace/api-zod";
import { validateClientOwnership, validateJobOwnership, validateEstimateOwnership } from "../lib/tenantGuard";
import { getJobFolderId, uploadFileToJobFolder, findFileInFolder, deleteFileFromDrive } from "../lib/googleDrive";
import { type InvoicePdfData } from "../lib/invoicePdf";
import { runInWorker } from "../lib/runInWorker";
import { sendOutlookEmail } from "../lib/outlookClient";
import { bumpRowUpdatedAtIfFresh, buildStaleRowConflict } from "../lib/rowConcurrency";
import { expectedUpdatedAtZ } from "@workspace/api-zod";
import { validateBody } from "../lib/validateBody";
import { nextInvoiceNumber, isInvoiceNumberConflict } from "../lib/invoiceNumber";
import { paramString } from "../lib/requireString";
import { sendGoogleReviewEmail } from "../lib/googleReviewEmail";
import { getCompanyIdentity } from "../lib/companyIdentity";

const router: IRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

// Wire-format schema for `PUT /invoices/{id}`. The generated `UpdateInvoiceBody`
// declares `expectedUpdatedAt: zod.date()` (orval is configured with
// `useDates: true`), but the value arrives over JSON as an ISO string, so
// we compose `CreateInvoiceBody` with a string-aware token schema.
const UpdateInvoiceBodyWire = CreateInvoiceBody.and(
  z.object({ expectedUpdatedAt: expectedUpdatedAtZ }),
);

// PATCH /invoices/:id/status — validate the status enum without dragging
// the rest of the invoice body through the wire.
const PatchInvoiceStatusBody = z.object({
  status: z.string().min(1, "status is required"),
});

// PATCH /invoices/:id/contractor-paid — flips the contractor-paid-out flag
// only; deliberately independent of the client-facing paid status (and of
// the archive side effects that flipping `status` carries).
const PatchInvoiceContractorPaidBody = z.object({
  contractorPaidOut: z.boolean(),
});

// POST /invoices/:id/send / /invoices/:id/attachments/upload — neither
// endpoint reads JSON fields on send, and the attachment upload only uses
// optional metadata fields alongside the multipart file. Schemas keep the
// 400 envelope consistent.
const EmptyBody = z.preprocess((v) => v ?? {}, z.object({}).strict());

const UploadInvoiceAttachmentBody = z.object({
  fileName: z.string().optional(),
  category: z.string().optional(),
});

// Post-payment Google review request. Fires at most once per invoice (the
// review_email_sent_at stamp) when the invoice first becomes "paid" and the
// client has an email on file. Best-effort: a mail failure never breaks the
// status update, and the stamp is only written after a successful send.
// Boot-race guard: the review_email_sent_at backfill (stamping historic paid
// invoices) runs asynchronously after the server starts listening. Until that
// migration is recorded, don't send — otherwise touching an old paid invoice
// in the pre-backfill window could retroactively email a past customer.
// Positive result is cached; a pending migration is re-checked per call.
let reviewEmailMigrationRan = false;
async function reviewEmailBackfillDone(): Promise<boolean> {
  if (reviewEmailMigrationRan) return true;
  const rows = await db.execute(
    sql`SELECT 1 FROM startup_migrations WHERE name = 'add_invoices_review_email_sent_at' LIMIT 1`,
  );
  reviewEmailMigrationRan = (rows.rowCount ?? 0) > 0;
  return reviewEmailMigrationRan;
}

export async function maybeSendReviewRequestEmail(
  invoice: { id: number; status: string; clientId: number | null; reviewEmailSentAt: Date | null },
  companyId: number,
): Promise<void> {
  try {
    if (invoice.status !== "paid" || invoice.reviewEmailSentAt || !invoice.clientId) return;
    if (!(await reviewEmailBackfillDone())) return;

    const [client] = await db
      .select({ email: clientsTable.email, firstName: clientsTable.firstName })
      .from(clientsTable)
      .where(and(eq(clientsTable.id, invoice.clientId), eq(clientsTable.companyId, companyId)));
    const to = (client?.email || "").trim();
    if (!to) return;

    // Per-company review link: no link configured = no review email for
    // this company. Leave the stamp unclaimed so setting a link later and
    // re-marking the invoice paid can still send.
    const [company] = await db
      .select({ name: companiesTable.name, googleReviewLink: companiesTable.googleReviewLink })
      .from(companiesTable)
      .where(eq(companiesTable.id, companyId));
    const reviewLink = (company?.googleReviewLink || "").trim();
    if (!company || !reviewLink) return;

    // Claim the stamp first so two concurrent "paid" updates can't both
    // send. If the send then fails, release the claim so a later retry
    // (re-marking paid) can send it.
    const [claimed] = await db
      .update(invoicesTable)
      .set({ reviewEmailSentAt: new Date() })
      .where(and(
        eq(invoicesTable.id, invoice.id),
        eq(invoicesTable.companyId, companyId),
        sql`${invoicesTable.reviewEmailSentAt} IS NULL`,
      ))
      .returning({ id: invoicesTable.id });
    if (!claimed) return;

    try {
      await sendGoogleReviewEmail({
        to,
        firstName: client?.firstName,
        companyName: company.name,
        reviewLink,
        // Phone comes from the branding identity helper (not the raw column)
        // so the legacy RCC row's empty phone still falls back to the
        // historical office number, matching every other client email.
        companyPhone: (await getCompanyIdentity(companyId)).phone,
      });
    } catch (sendErr) {
      await db
        .update(invoicesTable)
        .set({ reviewEmailSentAt: null })
        .where(and(eq(invoicesTable.id, invoice.id), eq(invoicesTable.companyId, companyId)));
      throw sendErr;
    }
  } catch (err) {
    console.error("Failed to send Google review email for invoice", invoice.id, err);
  }
}

const STALE_INVOICE_MESSAGE =
  "This invoice was modified by someone else. Reload to see the latest changes.";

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

interface InvoiceAttachment {
  name: string;
  url?: string;
  driveFileId?: string;
  category?: string;
  uploadedAt?: string;
  requiresSignature?: boolean;
  signatureData?: string;
  signerName?: string;
  signedAt?: string;
}

interface LineItem {
  description?: string;
  quantity?: number;
  unitPrice?: number;
  total?: number;
  [key: string]: unknown;
}

interface InvoiceTotals {
  subtotal: number;
  taxAmount: number;
  total: number;
  balance: number;
}

type InsertInvoiceRow = typeof invoicesTable.$inferInsert;
type SelectInvoiceRow = typeof invoicesTable.$inferSelect & {
  clientName?: string | null;
  jobTitle?: string | null;
  leadRccNumber?: string | null;
};

function calcTotals(lineItems: LineItem[], taxRatePercent: number, amountPaid: number): InvoiceTotals {
  const subtotal = (lineItems || []).reduce((sum, item) => sum + Number(item.total || 0), 0);
  const taxAmount = subtotal * (taxRatePercent / 100);
  const total = subtotal + taxAmount;
  const balance = total - amountPaid;
  return { subtotal, taxAmount, total, balance };
}

// Central archive rule: an invoice's linked job/lead only get archived once
// BOTH sides of the money are settled — the client paid us (status = "paid")
// AND the contractor has been paid out (contractorPaidOut = true). Either
// condition flipping back off un-archives them.
export function shouldArchiveInvoice(inv: { status: string; contractorPaidOut: boolean }): boolean {
  return inv.status === "paid" && inv.contractorPaidOut === true;
}

// Soft-archive (or restore) the work tied to an invoice when either payment
// condition flips. Archiving hides its job + the client's scheduled lead(s)
// from every active view; restoring brings them back. We only touch the
// `archived_at` flag — receipts, expenses, documents, and photos are left
// intact. Scoped to scheduled leads so a brand-new ("new") lead for a repeat
// customer is never hidden by an older job's payment.
async function setArchivedForInvoice(
  jobId: number | null,
  clientId: number | null,
  companyId: number,
  archived: boolean,
): Promise<void> {
  const archivedAt = archived ? new Date() : null;
  if (jobId != null) {
    await db
      .update(jobsTable)
      .set({ archivedAt, updatedAt: new Date() })
      .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)));
  }
  if (clientId != null) {
    await db
      .update(leadsTable)
      .set({ archivedAt, updatedAt: new Date() })
      .where(and(
        eq(leadsTable.companyId, companyId),
        eq(leadsTable.convertedToClientId, clientId),
        eq(leadsTable.stage, "scheduled"),
      ));
  }
}

// What marking an invoice paid by hand also does, for one paid online.
export async function settleInvoiceFollowUps(
  invoice: typeof invoicesTable.$inferSelect,
  companyId: number,
): Promise<void> {
  await setArchivedForInvoice(invoice.jobId, invoice.clientId, companyId, shouldArchiveInvoice(invoice));
  await maybeSendReviewRequestEmail(invoice, companyId);
}

router.get("/invoices", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const { status, clientId } = req.query as { status?: string; clientId?: string };
    let query = db
      .select({
        ...getTableColumns(invoicesTable),
        clientName: sql<string>`${clientsTable.firstName} || ' ' || ${clientsTable.lastName}`.as("client_name"),
        jobTitle: jobsTable.title,
        // Scalar subquery picks the most recent lead's RCC# for the invoice's client.
        // Using a subquery (not a leftJoin) avoids duplicating invoice rows when a
        // client has multiple leads.
        leadRccNumber: sql<string | null>`(
          SELECT ${leadsTable.rccNumber}
          FROM ${leadsTable}
          WHERE ${leadsTable.convertedToClientId} = ${invoicesTable.clientId}
            AND ${leadsTable.companyId} = ${companyId}
          ORDER BY ${leadsTable.createdAt} DESC
          LIMIT 1
        )`.as("lead_rcc_number"),
      })
      .from(invoicesTable)
      .leftJoin(clientsTable, and(eq(invoicesTable.clientId, clientsTable.id), eq(clientsTable.companyId, companyId)))
      .leftJoin(jobsTable, and(eq(invoicesTable.jobId, jobsTable.id), eq(jobsTable.companyId, companyId)))
      .where(and(
        eq(invoicesTable.companyId, companyId),
        status ? eq(invoicesTable.status, status) : undefined,
        clientId ? eq(invoicesTable.clientId, parseInt(clientId, 10)) : undefined,
      ))
      .$dynamic();

    const invoices = await query.orderBy(invoicesTable.createdAt);
    res.json(invoices.map((i) => formatInvoice(i as SelectInvoiceRow)));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch invoices" });
  }
});

router.post("/invoices", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const parsed = validateBody(req, res, CreateInvoiceBody);
    if (!parsed) return;
    const { lineItems: rawItems, taxRate: rawTaxRate, amountPaid: rawPaid, paymentMilestones: rawMilestones, attachments: rawAttachments, ...rest } = parsed;
    if (rest.clientId) {
      if (!(await validateClientOwnership(rest.clientId, companyId))) return void res.status(400).json({ error: "Client not found" });
    }
    if (rest.jobId) {
      if (!(await validateJobOwnership(rest.jobId, companyId))) return void res.status(400).json({ error: "Job not found" });
    }
    if (rest.estimateId) {
      if (!(await validateEstimateOwnership(rest.estimateId, companyId))) return void res.status(400).json({ error: "Estimate not found" });
    }
    const lineItems = (rawItems as LineItem[]) || [];
    const taxRate = Number(rawTaxRate || 0);
    const amountPaid = Number(rawPaid || 0);
    const { subtotal, taxAmount, total, balance } = calcTotals(lineItems, taxRate, amountPaid);
    const invoiceNumber = await nextInvoiceNumber(companyId);
    const [invoice] = await db.insert(invoicesTable).values({
      ...(rest as Partial<InsertInvoiceRow>),
      companyId,
      invoiceNumber,
      lineItems: lineItems as unknown[],
      paymentMilestones: ((rawMilestones as unknown[]) ?? []) as unknown[],
      attachments: ((rawAttachments as unknown[]) ?? []) as unknown[],
      taxRate: String(taxRate),
      amountPaid: String(amountPaid),
      subtotal: String(subtotal),
      taxAmount: String(taxAmount),
      total: String(total),
      balance: String(balance),
    } as InsertInvoiceRow).returning();
    res.status(201).json(formatInvoice({ ...invoice, clientName: null, jobTitle: null }));
  } catch (err) {
    if (isInvoiceNumberConflict(err)) {
      res.status(409).json({ error: "Invoice number was just taken by another request. Please retry." });
      return;
    }
    console.error(err);
    res.status(500).json({ error: "Failed to create invoice" });
  }
});

router.get("/invoices/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id);
    const [invoice] = await db
      .select({
        ...getTableColumns(invoicesTable),
        clientName: sql<string>`${clientsTable.firstName} || ' ' || ${clientsTable.lastName}`.as("client_name"),
        jobTitle: jobsTable.title,
      })
      .from(invoicesTable)
      .leftJoin(clientsTable, and(eq(invoicesTable.clientId, clientsTable.id), eq(clientsTable.companyId, companyId)))
      .leftJoin(jobsTable, and(eq(invoicesTable.jobId, jobsTable.id), eq(jobsTable.companyId, companyId)))
      .where(and(eq(invoicesTable.id, id), eq(invoicesTable.companyId, companyId)));
    if (!invoice) { res.status(404).json({ error: "Invoice not found" }); return; }
    res.json(formatInvoice(invoice as SelectInvoiceRow));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch invoice" });
  }
});

router.put("/invoices/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id);
    const parsed = validateBody(req, res, UpdateInvoiceBodyWire);
    if (!parsed) return;
    const { expectedUpdatedAt: expectedDate, lineItems: rawItems, taxRate: rawTaxRate, amountPaid: rawPaid, paymentMilestones: rawMilestones, attachments: rawAttachments, ...rest } = parsed;
    if (rest.clientId) {
      if (!(await validateClientOwnership(rest.clientId, companyId))) return void res.status(400).json({ error: "Client not found" });
    }
    if (rest.jobId) {
      if (!(await validateJobOwnership(rest.jobId, companyId))) return void res.status(400).json({ error: "Job not found" });
    }
    if (rest.estimateId) {
      if (!(await validateEstimateOwnership(rest.estimateId, companyId))) return void res.status(400).json({ error: "Estimate not found" });
    }
    const lineItems = (rawItems as LineItem[]) || [];
    const taxRate = Number(rawTaxRate || 0);
    const amountPaid = Number(rawPaid || 0);
    const { subtotal, taxAmount, total, balance } = calcTotals(lineItems, taxRate, amountPaid);

    const newUpdatedAt = await bumpRowUpdatedAtIfFresh(invoicesTable, id, companyId, expectedDate);
    if (!newUpdatedAt) {
      const stale = await buildStaleRowConflict(invoicesTable, id, companyId, STALE_INVOICE_MESSAGE);
      if (stale) return void res.status(409).json(stale);
      res.status(404).json({ error: "Invoice not found" });
      return;
    }

    // Gate the payload write on the updatedAt we just bumped to so that a
    // concurrent writer who also observed and bumped past `newUpdatedAt`
    // can't be silently overwritten — the WHERE will match zero rows and
    // we'll surface a 409.
    const [invoice] = await db.update(invoicesTable).set({
      ...(rest as Partial<InsertInvoiceRow>),
      lineItems: lineItems as unknown[],
      paymentMilestones: ((rawMilestones as unknown[]) ?? []) as unknown[],
      attachments: ((rawAttachments as unknown[]) ?? []) as unknown[],
      taxRate: String(taxRate),
      amountPaid: String(amountPaid),
      subtotal: String(subtotal),
      taxAmount: String(taxAmount),
      total: String(total),
      balance: String(balance),
    } as Partial<InsertInvoiceRow>).where(and(
      eq(invoicesTable.id, id),
      eq(invoicesTable.companyId, companyId),
      sql`date_trunc('milliseconds', ${invoicesTable.updatedAt}) = ${newUpdatedAt}`,
    )).returning();

    if (!invoice) {
      const stale = await buildStaleRowConflict(invoicesTable, id, companyId, STALE_INVOICE_MESSAGE);
      if (stale) return void res.status(409).json(stale);
      res.status(404).json({ error: "Invoice not found" });
      return;
    }

    // If this edit flipped the invoice to paid, trigger the one-time
    // "leave us a Google review" email.
    await maybeSendReviewRequestEmail(invoice, companyId);

    res.json(formatInvoice({ ...invoice, clientName: null, jobTitle: null }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update invoice" });
  }
});

router.patch("/invoices/:id/status", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id);
    const parsed = validateBody(req, res, PatchInvoiceStatusBody);
    if (!parsed) return;
    const { status } = parsed;

    const updates: Record<string, unknown> = { status, updatedAt: new Date() };

    if (status === "paid") {
      updates.amountPaid = sql`${invoicesTable.total}`;
      updates.balance = "0";
    } else if (status === "draft") {
      updates.amountPaid = "0";
      updates.balance = sql`${invoicesTable.total}`;
    }

    const [invoice] = await db
      .update(invoicesTable)
      .set(updates)
      .where(and(eq(invoicesTable.id, id), eq(invoicesTable.companyId, companyId)))
      .returning();
    if (!invoice) { res.status(404).json({ error: "Invoice not found" }); return; }

    // Archive only when BOTH the client has paid (status = paid) AND the
    // contractor payout is done. Reverting the status un-archives. Receipts,
    // expenses, documents and photos are never touched.
    await setArchivedForInvoice(invoice.jobId, invoice.clientId, companyId, shouldArchiveInvoice(invoice));

    // Marking paid triggers the one-time "leave us a Google review" email.
    await maybeSendReviewRequestEmail(invoice, companyId);

    res.json(formatInvoice({ ...invoice, clientName: null, jobTitle: null }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update invoice status" });
  }
});

router.patch("/invoices/:id/contractor-paid", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id);
    const parsed = validateBody(req, res, PatchInvoiceContractorPaidBody);
    if (!parsed) return;

    const [invoice] = await db
      .update(invoicesTable)
      .set({ contractorPaidOut: parsed.contractorPaidOut, updatedAt: new Date() })
      .where(and(eq(invoicesTable.id, id), eq(invoicesTable.companyId, companyId)))
      .returning();
    if (!invoice) { res.status(404).json({ error: "Invoice not found" }); return; }

    // Apply the shared archive rule: toggling the payout on for an
    // already-paid invoice archives its job/lead; toggling it off (or the
    // invoice not being paid yet) keeps/restores them in the active views.
    await setArchivedForInvoice(invoice.jobId, invoice.clientId, companyId, shouldArchiveInvoice(invoice));

    res.json(formatInvoice({ ...invoice, clientName: null, jobTitle: null }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update contractor paid status" });
  }
});

router.post("/invoices/:id/send", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    if (!validateBody(req, res, EmptyBody)) return;
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid invoice id" }); return; }

    const [invoice] = await db
      .select()
      .from(invoicesTable)
      .where(and(eq(invoicesTable.id, id), eq(invoicesTable.companyId, companyId)));
    if (!invoice) { res.status(404).json({ error: "Invoice not found" }); return; }

    if (!invoice.clientId) {
      res.status(400).json({ error: "Invoice has no client attached" });
      return;
    }

    const [client] = await db
      .select()
      .from(clientsTable)
      .where(and(eq(clientsTable.id, invoice.clientId), eq(clientsTable.companyId, companyId)));
    if (!client) { res.status(400).json({ error: "Client not found" }); return; }
    if (!client.email) {
      res.status(400).json({ error: "Client has no email address on file" });
      return;
    }

    let job: { id: number; title: string; clientId: number | null } | null = null;
    if (invoice.jobId) {
      const [j] = await db
        .select({ id: jobsTable.id, title: jobsTable.title, clientId: jobsTable.clientId })
        .from(jobsTable)
        .where(eq(jobsTable.id, invoice.jobId));
      if (j) job = j;
    }
    // Fallback: invoices created without a jobId still need a Drive home —
    // use the latest job for the client.
    if (!job) {
      const [j] = await db
        .select({ id: jobsTable.id, title: jobsTable.title, clientId: jobsTable.clientId })
        .from(jobsTable)
        .where(and(eq(jobsTable.clientId, invoice.clientId), eq(jobsTable.companyId, companyId)))
        .orderBy(desc(jobsTable.id));
      if (j) job = j;
    }

    let rccNumber: string | null = null;
    let scopeOfWork = "";
    let projectManagerName: string | undefined;
    let projectManagerPhone: string | undefined;

    if (invoice.estimateId) {
      const [est] = await db
        .select()
        .from(estimatesTable)
        .where(and(eq(estimatesTable.id, invoice.estimateId), eq(estimatesTable.companyId, companyId)));
      if (est?.notes) {
        try {
          const parsed = JSON.parse(est.notes);
          if (parsed && parsed._quoteData) {
            scopeOfWork = (parsed.scopeOfWork as string) ?? "";
            projectManagerName = parsed.projectManagerName as string | undefined;
            projectManagerPhone = parsed.projectManagerPhone as string | undefined;
          }
        } catch {}
      }
    }

    const [lead] = await db
      .select({ rccNumber: leadsTable.rccNumber })
      .from(leadsTable)
      .where(eq(leadsTable.convertedToClientId, invoice.clientId))
      .orderBy(desc(leadsTable.id));
    rccNumber = lead?.rccNumber ?? null;

    const clientName = `${client.firstName ?? ""} ${client.lastName ?? ""}`.trim() || `Client #${client.id}`;
    const folderTitle = job?.title || invoice.title || `Invoice ${invoice.invoiceNumber}`;

    const pdfBytes = await runInWorker<Uint8Array, InvoicePdfData>("invoicePdfWorker", {
      companyId: invoice.companyId ?? null,
      invoiceNumber: invoice.invoiceNumber,
      date: invoice.createdAt ? invoice.createdAt.toISOString() : new Date().toISOString(),
      clientName,
      clientEmail: client.email ?? undefined,
      clientPhone: client.phone ?? undefined,
      clientAddress: client.address ?? undefined,
      projectManagerName,
      projectManagerPhone,
      scopeOfWork,
      lineItems: (invoice.lineItems as InvoicePdfData["lineItems"]) || [],
      subtotal: Number(invoice.subtotal ?? 0),
      taxRate: Number(invoice.taxRate ?? 0),
      taxAmount: Number(invoice.taxAmount ?? 0),
      total: Number(invoice.total ?? 0),
      amountPaid: Number(invoice.amountPaid ?? 0),
      balance: Number(invoice.balance ?? 0),
      paymentMilestones: Array.isArray(invoice.paymentMilestones)
        ? (invoice.paymentMilestones as { label: string; percent?: number; amount?: number | string; paid?: boolean }[])
        : [],
      additionalNotes: typeof invoice.notes === "string" ? invoice.notes : "",
    });
    const pdfBuffer = Buffer.from(pdfBytes.buffer, pdfBytes.byteOffset, pdfBytes.byteLength);

    const fileName = `RCC_Invoice_${invoice.invoiceNumber}.pdf`;
    const PDF_VERSION_TAG = "[v1]";
    const docNotes = `${PDF_VERSION_TAG} Auto-generated invoice PDF for ${invoice.invoiceNumber}`;

    // Always upload to Drive — fall back to a client-named folder if no job row exists.
    const folderId = await getJobFolderId(rccNumber, folderTitle);
    let driveFileId: string | undefined;

    if (job) {
      const existingDocs = await db
        .select({ id: jobDocumentsTable.id, driveFileId: jobDocumentsTable.driveFileId })
        .from(jobDocumentsTable)
        .where(and(
          eq(jobDocumentsTable.jobId, job.id),
          eq(jobDocumentsTable.fileName, fileName),
          eq(jobDocumentsTable.category, "invoice"),
        ));
      for (const stale of existingDocs) {
        if (!stale.driveFileId) continue;
        try { await deleteFileFromDrive(stale.driveFileId); }
        catch (err) { console.warn(`[Invoice PDF] Could not delete stale Drive file ${stale.driveFileId}:`, err); }
      }
      if (existingDocs.length > 0) {
        await db.delete(jobDocumentsTable).where(inArray(jobDocumentsTable.id, existingDocs.map((d) => d.id)));
      }
    }
    const orphan = await findFileInFolder(fileName, folderId);
    if (orphan) {
      try { await deleteFileFromDrive(orphan.id); }
      catch (err) { console.warn(`[Invoice PDF] Could not delete orphan Drive file ${orphan.id}:`, err); }
    }

    const uploaded = await uploadFileToJobFolder(rccNumber, folderTitle, pdfBuffer, fileName, "application/pdf");
    driveFileId = uploaded.driveFileId;

    if (job) {
      await db.insert(jobDocumentsTable).values({
        jobId: job.id,
        driveFileId,
        fileName,
        fileType: "application/pdf",
        category: "invoice",
        notes: docNotes,
        companyId: invoice.companyId,
      });
    }

    const balance = Number(invoice.balance ?? 0);
    const total = Number(invoice.total ?? 0);
    const amountLine = balance > 0.005
      ? `<p>Amount due: <strong>$${balance.toFixed(2)}</strong> (Total: $${total.toFixed(2)})</p>`
      : `<p>This invoice is <strong>paid in full</strong>. Total: $${total.toFixed(2)}</p>`;

    // White-label: sign the email as the sending company, never a
    // hardcoded default.
    const identity = await getCompanyIdentity(companyId);
    const safeCompany = identity.name
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const signatureLines = [safeCompany, identity.phone ? identity.phone : null]
      .filter(Boolean)
      .join("<br/>");
    const html = `
      <p>Hi ${clientName},</p>
      <p>Please find attached invoice <strong>#${invoice.invoiceNumber}</strong>${invoice.title ? ` for <em>${invoice.title}</em>` : ""}.</p>
      ${amountLine}
      <p>If you have any questions, just reply to this email or reach out to your project manager.</p>
      <p>Thank you,<br/>${signatureLines}</p>
    `;

    await sendOutlookEmail({
      to: client.email,
      subject: `Invoice #${invoice.invoiceNumber} from ${identity.name}`,
      html,
      attachments: [{
        name: fileName,
        contentBytes: pdfBuffer.toString("base64"),
        contentType: "application/pdf",
      }],
      companyId,
    });

    if (invoice.status === "draft") {
      await db.update(invoicesTable)
        .set({ status: "sent", updatedAt: new Date() })
        .where(and(eq(invoicesTable.id, id), eq(invoicesTable.companyId, companyId)));
    }

    res.json({ ok: true, sentTo: client.email, fileName, driveFileId: driveFileId ?? null });
  } catch (err) {
    console.error("Send invoice error:", err);
    const message = err instanceof Error ? err.message : "Failed to send invoice";
    res.status(500).json({ error: message });
  }
});

router.post("/invoices/:id/attachments/upload", upload.single("file"), async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const parsedBody = validateBody(req, res, UploadInvoiceAttachmentBody);
    if (!parsedBody) return;
    const id = parseInt(paramString(req.params.id, "id"), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid invoice id" }); return; }

    const [invoice] = await db
      .select()
      .from(invoicesTable)
      .where(and(eq(invoicesTable.id, id), eq(invoicesTable.companyId, companyId)));
    if (!invoice) { res.status(404).json({ error: "Invoice not found" }); return; }

    const file = req.file;
    if (!file) { res.status(400).json({ error: "No file provided" }); return; }
    if (!ALLOWED_DOC_TYPES.has(file.mimetype)) {
      res.status(415).json({ error: "File type not supported" });
      return;
    }

    const fileName = String(parsedBody.fileName || file.originalname).slice(0, 255);
    const category = parsedBody.category ? String(parsedBody.category).slice(0, 50) : "general";

    let folderTitle = `Invoice ${invoice.invoiceNumber}`;
    let rccNumber: string | null = null;
    if (invoice.jobId) {
      const [job] = await db.select({ title: jobsTable.title, clientId: jobsTable.clientId }).from(jobsTable).where(eq(jobsTable.id, invoice.jobId));
      if (job) {
        folderTitle = job.title;
        const [lead] = await db
          .select({ rccNumber: leadsTable.rccNumber })
          .from(leadsTable)
          .where(eq(leadsTable.convertedToClientId, job.clientId));
        rccNumber = lead?.rccNumber ?? null;
      }
    }

    const { driveFileId } = await uploadFileToJobFolder(rccNumber, folderTitle, file.buffer, fileName, file.mimetype);

    const existing = (invoice.attachments as InvoiceAttachment[]) || [];
    const next: InvoiceAttachment[] = [
      ...existing,
      {
        name: fileName,
        driveFileId,
        category,
        uploadedAt: new Date().toISOString(),
      },
    ];

    const [updated] = await db
      .update(invoicesTable)
      .set({ attachments: next, updatedAt: new Date() })
      .where(and(eq(invoicesTable.id, id), eq(invoicesTable.companyId, companyId)))
      .returning();

    res.status(201).json(formatInvoice({ ...updated, clientName: null, jobTitle: null }));
  } catch (err) {
    console.error("Invoice attachment upload error:", err);
    res.status(500).json({ error: "Failed to upload attachment" });
  }
});

function formatInvoice(i: SelectInvoiceRow) {
  return {
    ...i,
    subtotal: Number(i.subtotal),
    taxRate: Number(i.taxRate),
    taxAmount: Number(i.taxAmount),
    total: Number(i.total),
    amountPaid: Number(i.amountPaid),
    balance: Number(i.balance),
    lineItems: Array.isArray(i.lineItems) ? i.lineItems : [],
    createdAt: i.createdAt instanceof Date ? i.createdAt.toISOString() : i.createdAt,
    updatedAt: i.updatedAt instanceof Date ? i.updatedAt.toISOString() : i.updatedAt,
  };
}

export default router;
