import { db, leadsTable, estimatesTable, invoicesTable, jobsTable, notificationsTable } from "@workspace/db";
import { eq, and, sql, desc } from "drizzle-orm";
import { nextInvoiceNumber } from "./invoiceNumber";
import { resolveWorkerPayout, getCompanySubPayoutPercent } from "./payout";

type Database = typeof db;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type DbOrTx = Database | Transaction;

type InvoiceLineItem = {
  description?: string;
  quantity?: number;
  unitPrice?: number;
  total?: number;
  [key: string]: unknown;
};

export interface CreateDraftInvoiceResult {
  invoiceId: number | null;
  // True when an open invoice for this lead's client (+ linked estimate)
  // already exists and the helper skipped insertion.
  alreadyExists: boolean;
  // True when the lead row was missing or had no `convertedToClientId`
  // — there is nothing to invoice against in that case.
  skipped: boolean;
}

// Shared "create draft invoice for a completed lead" logic.
//
// Three completion paths call this:
//   - PUT /leads/:id          (admin pipeline drag to Completed)
//   - POST /leads/:id/convert (admin convert button)
//   - POST /worker-portal/leads/:id/complete (Mark Complete from phone)
//
// The helper:
//   1. SELECT ... FOR UPDATE the lead inside the caller's transaction so
//      two concurrent completions can't both pass the dup-invoice check.
//   2. No-ops if the lead is missing, scoped to a different company, or
//      has no `convertedToClientId` (worker portal can mark a lead
//      complete before it's ever been converted into a client — that
//      matches the admin PUT behavior, which also creates no invoice
//      in that case).
//   3. ALWAYS hands the linked job off to Invoicing — flips it to
//      "completed" (so it drops off Scheduled Leads) and links it to the
//      invoice — whether the invoice is freshly created OR already existed.
//      This is critical: a client who already has an open invoice (e.g. the
//      convert flow created one) would otherwise keep its job stuck on
//      Scheduled Leads forever, because the dup-invoice short-circuit used
//      to return before the job was ever flipped.
//   4. Picks the linked estimate the same way the original convert
//      endpoint did (no explicit ordering) so all paths produce
//      equivalent invoices.
//   5. No-ops the INSERT if a non-void/cancelled invoice for this
//      client+estimate already exists — keeps the call idempotent across
//      retries and across the multiple completion paths.
//   6. Otherwise allocates an invoice number via the shared atomic
//      counter and inserts a draft invoice.
export async function createDraftInvoiceForCompletedLead(
  tx: DbOrTx,
  companyId: number,
  leadId: number,
): Promise<CreateDraftInvoiceResult> {
  const [existingLead] = await tx
    .select()
    .from(leadsTable)
    .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)))
    .for("update");

  if (!existingLead || !existingLead.convertedToClientId) {
    return { invoiceId: null, alreadyExists: false, skipped: true };
  }

  const completedClientId = existingLead.convertedToClientId;

  // Resolve the job this lead was scheduled into FIRST, so the hand-off to
  // Invoicing happens on every non-skipped path below (new invoice OR dup).
  // Deterministically pick the job scheduled FROM THIS lead (not just the
  // latest job for the client — a repeat client can have several). The
  // `/jobs/from-lead` route stamps the job title with `RCC #${rccNumber} — …`,
  // so match on that prefix first; otherwise fall back to the client's
  // latest job. Photos, documents, expenses and crew assignments stay
  // anchored to the job_id row; the invoice-folder view reads them via this
  // link.
  let linkedJob: { id: number; status: string } | null = null;
  if (existingLead.rccNumber) {
    const [byRcc] = await tx
      .select({ id: jobsTable.id, status: jobsTable.status })
      .from(jobsTable)
      .where(
        and(
          eq(jobsTable.clientId, completedClientId),
          eq(jobsTable.companyId, companyId),
          sql`(${jobsTable.title} LIKE ${"RCC #" + existingLead.rccNumber + "%"} OR ${jobsTable.title} LIKE ${"#" + existingLead.rccNumber + " %"})`,
        ),
      )
      .orderBy(desc(jobsTable.createdAt))
      .limit(1);
    linkedJob = byRcc ?? null;
  }
  if (!linkedJob) {
    const [fallback] = await tx
      .select({ id: jobsTable.id, status: jobsTable.status })
      .from(jobsTable)
      .where(and(eq(jobsTable.clientId, completedClientId), eq(jobsTable.companyId, companyId)))
      .orderBy(desc(jobsTable.createdAt))
      .limit(1);
    linkedJob = fallback ?? null;
  }
  const linkedJobId = linkedJob?.id ?? null;

  // Flip the linked job to "completed" — runs on both the new-invoice and
  // already-exists paths so the card always leaves Scheduled Leads.
  const completeLinkedJob = async (): Promise<void> => {
    if (linkedJob && linkedJob.status !== "completed") {
      await tx
        .update(jobsTable)
        .set({ status: "completed", updatedAt: new Date() })
        .where(and(eq(jobsTable.id, linkedJob.id), eq(jobsTable.companyId, companyId)));
    }
  };

  const existingEstimates = await tx
    .select()
    .from(estimatesTable)
    .where(and(eq(estimatesTable.clientId, completedClientId), eq(estimatesTable.companyId, companyId)));
  const linkedEstimateId = existingEstimates.length > 0 ? existingEstimates[0].id : null;

  // Dedup the invoice on the *job*, not the client. Keying on the client
  // (any non-void/cancelled invoice, optionally scoped to an estimate)
  // meant a client who already had ANY prior invoice — including an old
  // PAID one (paid = archived/hidden in the UI) — would short-circuit the
  // INSERT when a *different*, newly completed job came through: the job
  // flipped off Scheduled Leads but no new draft ever appeared on the
  // Invoices page. Each job earns its own invoice, so dedup on jobId when
  // we resolved one (this still keeps re-completing the SAME job
  // idempotent, because its draft is stamped with that jobId on insert).
  // Only when no job could be resolved at all do we fall back to the old
  // client(+estimate) idempotency, so retries of that edge case don't
  // double-insert.
  const dupConditions =
    linkedJobId != null
      ? [
          eq(invoicesTable.companyId, companyId),
          eq(invoicesTable.jobId, linkedJobId),
          sql`${invoicesTable.status} NOT IN ('void', 'cancelled')`,
        ]
      : [
          eq(invoicesTable.companyId, companyId),
          eq(invoicesTable.clientId, completedClientId),
          sql`${invoicesTable.status} NOT IN ('void', 'cancelled')`,
          ...(linkedEstimateId != null
            ? [eq(invoicesTable.estimateId, linkedEstimateId)]
            : []),
        ];
  const [dupInvoice] = await tx
    .select({ id: invoicesTable.id, jobId: invoicesTable.jobId })
    .from(invoicesTable)
    .where(and(...dupConditions))
    .limit(1);

  if (dupInvoice) {
    // Complete the hand-off even though we're not inserting a new invoice:
    // flip the job, and backfill the existing invoice's job link if it was
    // created before the job existed (or by a path that didn't set it). The
    // jobId update intentionally does NOT bump the invoice's updatedAt — it's
    // an internal reconciliation that must not invalidate an in-flight
    // optimistic-concurrency token on a user's open invoice edit.
    await completeLinkedJob();
    if (dupInvoice.jobId == null && linkedJobId != null) {
      await tx
        .update(invoicesTable)
        .set({ jobId: linkedJobId })
        .where(and(eq(invoicesTable.id, dupInvoice.id), eq(invoicesTable.companyId, companyId)));
    }
    return { invoiceId: dupInvoice.id, alreadyExists: true, skipped: false };
  }

  const estValue = parseFloat(existingLead.estimatedValue?.replace(/[^0-9.]/g, "") || "0");
  const fallbackLineItems: InvoiceLineItem[] = estValue > 0
    ? [{ description: existingLead.projectType || "Project", quantity: 1, unitPrice: estValue, total: estValue }]
    : [];
  let invoiceLineItems: InvoiceLineItem[] = fallbackLineItems;
  let invoiceSubtotal: number = estValue;
  let invoiceTaxRate = "0";
  let invoiceTaxAmount = "0";
  let invoiceTotal = String(estValue);
  let invoiceNotes = existingLead.notes;
  if (existingEstimates.length > 0) {
    const est = existingEstimates[0];
    const estItems: InvoiceLineItem[] = Array.isArray(est.lineItems) ? (est.lineItems as InvoiceLineItem[]) : [];
    if (estItems.length > 0) invoiceLineItems = estItems;
    invoiceSubtotal = Number(est.subtotal) || estValue;
    invoiceTaxRate = String(est.taxRate || "0");
    invoiceTaxAmount = String(est.taxAmount || "0");
    invoiceTotal = String(est.total || estValue);
    if (est.notes) invoiceNotes = est.notes;
  }

  const invoiceNumber = await nextInvoiceNumber(
    companyId,
    tx as unknown as Parameters<typeof nextInvoiceNumber>[1],
  );
  const [invoice] = await tx.insert(invoicesTable).values({
    invoiceNumber,
    clientId: completedClientId,
    companyId,
    estimateId: linkedEstimateId,
    jobId: linkedJobId,
    title: `${existingLead.projectType || "Project"} - ${existingLead.firstName} ${existingLead.lastName}`,
    status: "draft",
    subtotal: String(invoiceSubtotal),
    taxRate: invoiceTaxRate,
    taxAmount: invoiceTaxAmount,
    total: invoiceTotal,
    amountPaid: "0",
    balance: invoiceTotal,
    lineItems: invoiceLineItems,
    notes: invoiceNotes,
  }).returning();

  await completeLinkedJob();

  // Now that the job has genuinely been sent to invoicing (a fresh draft was
  // created), raise an admin "payout due" notification carrying the contractor
  // payout amount. This fires only on the fresh-insert path — the dup-invoice
  // path above means the job was already handed off, so it won't double-notify
  // on a re-completion. The amount prefers the admin-set `leads.payout`, falling
  // back to the suggested formula (estimated value − RCC's 25% profit + 14%
  // overhead). Skipped
  // when no usable amount can be resolved (no estimate / zero payout) so the
  // office isn't pinged with a meaningless "$0.00 due".
  const payout = resolveWorkerPayout(
    existingLead.payout,
    existingLead.estimatedValue,
    await getCompanySubPayoutPercent(companyId),
  );
  if (payout != null && payout > 0) {
    const customerName = `${existingLead.firstName ?? ""} ${existingLead.lastName ?? ""}`.trim();
    const label = existingLead.rccNumber
      ? `#${existingLead.rccNumber}`
      : customerName || `Lead #${existingLead.id}`;
    const amountText = payout.toLocaleString("en-US", {
      style: "currency",
      currency: "USD",
    });
    await tx.insert(notificationsTable).values({
      companyId,
      type: "payout_due",
      title: "Contractor payout due",
      message: `${label} was sent to invoicing — ${amountText} payout is due. Check it off once paid.`,
      relatedType: "invoice",
      relatedId: invoice.id,
    });
  }

  return { invoiceId: invoice.id, alreadyExists: false, skipped: false };
}
