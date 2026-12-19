import { Router, type IRouter } from "express";
import { db, clientsTable, invoicesTable, scheduleTable, jobsTable, jobPhotosTable, estimatesTable, signingTokensTable, jobDepositsTable, type Invoice } from "@workspace/db";
import { eq, and, gte, lte, sql, inArray, desc } from "drizzle-orm";
import { computeDepositAuto } from "../lib/depositAuto";
import { confirmClientPayment, getJobDeposit, invoiceOwedCents, PaymentError, startClientPayment } from "../lib/connect";
import { getTrustedPublicBaseUrl } from "../lib/publicBaseUrl";

interface PaymentMilestone {
  label: string;
  percent: number;
  amount: number;
  paid: boolean;
  paidAt?: string;
}

interface InvoiceAttachment {
  name: string;
  objectPath: string;
  url?: string;
  requiresSignature?: boolean;
  signatureData?: string;
  signerName?: string;
  signedAt?: string;
}

const router: IRouter = Router();

async function getClientByToken(token: string) {
  const [client] = await db
    .select()
    .from(clientsTable)
    .where(eq(clientsTable.portalToken, token));
  return client || null;
}

router.get("/portal/:token", async (req, res) => {
  try {
    const client = await getClientByToken(req.params.token);
    if (!client) { res.status(404).json({ error: "Portal not found" }); return; }

    const invoices = await db
      .select()
      .from(invoicesTable)
      .where(
        and(
          eq(invoicesTable.clientId, client.id),
          sql`${invoicesTable.status} NOT IN ('draft', 'paid')`
        )
      )
      .orderBy(invoicesTable.createdAt);

    const today = new Date();
    const thirtyDaysOut = new Date();
    thirtyDaysOut.setDate(thirtyDaysOut.getDate() + 30);

    const scheduled = await db
      .select({ date: scheduleTable.date })
      .from(scheduleTable)
      .where(
        and(
          gte(scheduleTable.date, today.toISOString().slice(0, 10)),
          lte(scheduleTable.date, thirtyDaysOut.toISOString().slice(0, 10)),
          eq(scheduleTable.companyId, client.companyId)
        )
      );

    const bookedDates = new Set(scheduled.map((s) => s.date));
    const availableDates: string[] = [];
    for (let i = 1; i <= 30; i++) {
      const d = new Date();
      d.setDate(d.getDate() + i);
      const day = d.getDay();
      if (day !== 0 && day !== 6) {
        const dateStr = d.toISOString().slice(0, 10);
        if (!bookedDates.has(dateStr)) availableDates.push(dateStr);
      }
    }

    const clientJobs = await db
      .select({
        id: jobsTable.id,
        title: jobsTable.title,
        status: jobsTable.status,
        startDate: jobsTable.startDate,
        depositLink: jobsTable.depositLink,
        depositPaidOverride: jobsTable.depositPaidOverride,
        totalValue: jobsTable.totalValue,
      })
      .from(jobsTable)
      .where(eq(jobsTable.clientId, client.id));

    // Deposit paid: manual override wins; otherwise auto-computed from
    // recorded deposits vs 25% of the job's quote total (same rule as RTP).
    const jobIds0 = clientJobs.map(j => j.id);
    const depositSums = jobIds0.length > 0
      ? await db
          .select({ jobId: jobDepositsTable.jobId, total: sql<string>`coalesce(sum(${jobDepositsTable.amount}), 0)` })
          .from(jobDepositsTable)
          .where(inArray(jobDepositsTable.jobId, jobIds0))
          .groupBy(jobDepositsTable.jobId)
      : [];
    const depositByJob = new Map(depositSums.map(d => [d.jobId, Number(d.total)]));

    // Published quotes for this client, with signed state and — for unsigned
    // ones — the active signing token so the portal can link straight to the
    // review-and-sign page. Safe to expose here: the portal token already
    // authenticates this same client.
    const estimates = await db
      .select({
        id: estimatesTable.id,
        estimateNumber: estimatesTable.estimateNumber,
        title: estimatesTable.title,
        total: estimatesTable.total,
        notes: estimatesTable.notes,
        createdAt: estimatesTable.createdAt,
      })
      .from(estimatesTable)
      .where(and(eq(estimatesTable.clientId, client.id), eq(estimatesTable.status, "published")))
      .orderBy(desc(estimatesTable.createdAt));

    const unsignedIds: number[] = [];
    const quotes = estimates.map((e) => {
      let signed = false;
      let signedAt: string | null = null;
      try {
        const quoteData = e.notes ? JSON.parse(e.notes)?._quoteData : null;
        if (quoteData?.clientSignature) {
          signed = true;
          signedAt = quoteData.clientSignedAt ?? null;
        }
      } catch { /* malformed notes JSON — treat as unsigned */ }
      if (!signed) unsignedIds.push(e.id);
      return {
        id: e.id,
        estimateNumber: e.estimateNumber,
        title: e.title,
        total: String(e.total ?? "0"),
        signed,
        signedAt,
        signToken: null as string | null,
        createdAt: e.createdAt instanceof Date ? e.createdAt.toISOString() : e.createdAt,
      };
    });
    if (unsignedIds.length > 0) {
      const tokens = await db
        .select({ token: signingTokensTable.token, documentId: signingTokensTable.documentId, createdAt: signingTokensTable.createdAt })
        .from(signingTokensTable)
        .where(and(
          eq(signingTokensTable.documentType, "estimate"),
          inArray(signingTokensTable.documentId, unsignedIds),
          eq(signingTokensTable.status, "pending"),
        ))
        .orderBy(desc(signingTokensTable.createdAt));
      for (const q of quotes) {
        if (!q.signed) q.signToken = tokens.find(tk => tk.documentId === q.id)?.token ?? null;
      }
    }

    const jobIds = clientJobs.map(j => j.id);
    const photos = jobIds.length > 0
      ? await db.select().from(jobPhotosTable)
          .where(and(inArray(jobPhotosTable.jobId, jobIds), eq(jobPhotosTable.visibleToClient, true)))
          .orderBy(jobPhotosTable.createdAt)
      : [];

    res.json({
      client: {
        id: client.id,
        firstName: client.firstName,
        lastName: client.lastName,
        company: client.company,
        email: client.email,
        phone: client.phone,
      },
      invoices: invoices.map(formatInvoice),
      quotes,
      jobs: clientJobs.map((j) => {
        const quoteTotal = j.totalValue != null ? Number(j.totalValue) : null;
        const depositsTotal = depositByJob.get(j.id) ?? 0;
        const { depositAutoPaid } = computeDepositAuto(depositsTotal, quoteTotal);
        const depositPaid = j.depositPaidOverride ?? depositAutoPaid;
        return {
          id: j.id,
          title: j.title,
          status: j.status,
          startDate: j.startDate,
          depositPaid,
          depositLink: depositPaid ? null : j.depositLink,
        };
      }),
      availableDates,
      jobPhotos: photos.map(p => ({
        id: p.id,
        jobId: p.jobId,
        jobTitle: clientJobs.find(j => j.id === p.jobId)?.title ?? "Job",
        objectPath: p.objectPath,
        caption: p.caption,
        createdAt: p.createdAt,
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to load portal" });
  }
});

router.post("/portal/:token/book", async (req, res) => {
  try {
    const client = await getClientByToken(req.params.token);
    if (!client) { res.status(404).json({ error: "Portal not found" }); return; }

    const { date, startTime, notes } = req.body;
    if (!date || typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      res.status(400).json({ error: "A valid date (YYYY-MM-DD) is required" });
      return;
    }

    // Server-side date validation: must be a future weekday within the 30-day window
    const requestedDate = new Date(date + "T00:00:00Z");
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const maxDate = new Date(today);
    maxDate.setUTCDate(maxDate.getUTCDate() + 30);
    const dayOfWeek = requestedDate.getUTCDay();

    if (requestedDate <= today) {
      res.status(400).json({ error: "Booking date must be in the future" });
      return;
    }
    if (requestedDate > maxDate) {
      res.status(400).json({ error: "Booking date must be within the next 30 days" });
      return;
    }
    if (dayOfWeek === 0 || dayOfWeek === 6) {
      res.status(400).json({ error: "Booking date must be a weekday (Mon–Fri)" });
      return;
    }

    // Atomic check-and-insert prevents concurrent double-booking races
    let entryId: number;
    let conflict = false;

    await db.transaction(async (tx) => {
      const existing = await tx
        .select({ id: scheduleTable.id })
        .from(scheduleTable)
        .where(and(eq(scheduleTable.date, date), eq(scheduleTable.companyId, client.companyId)));
      if (existing.length > 0) {
        conflict = true;
        return;
      }
      const [entry] = await tx
        .insert(scheduleTable)
        .values({
          title: `Estimate Request – ${client.firstName} ${client.lastName}`,
          date,
          startTime: startTime || null,
          notes: notes ? `${notes}\n\nClient contact: ${client.phone || client.email || "N/A"}` : `Client contact: ${client.phone || client.email || "N/A"}`,
          type: "estimate_request",
          companyId: client.companyId,
        })
        .returning();
      entryId = entry.id;
    });

    if (conflict) {
      res.status(409).json({ error: "This date is no longer available. Please choose another date." });
      return;
    }

    res.status(201).json({ success: true, scheduleId: entryId! });
  } catch (err) {
    // PostgreSQL unique constraint violation (race path: two requests beat each other's check)
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === '23505') {
      res.status(409).json({ error: "This date is no longer available. Please choose another date." });
      return;
    }
    console.error(err);
    res.status(500).json({ error: "Failed to create booking" });
  }
});

router.post("/portal/:token/jobs/:jobId/pay-deposit", async (req, res) => {
  try {
    const client = await getClientByToken(req.params.token);
    if (!client) { res.status(404).json({ error: "Portal not found" }); return; }
    const jobId = parseInt(req.params.jobId, 10);
    const deposit = Number.isFinite(jobId) ? await getJobDeposit(client.companyId, client.id, jobId) : null;
    if (!deposit) { res.status(404).json({ error: "Job not found" }); return; }
    if (deposit.settled) { res.status(400).json({ error: "The deposit has already been paid. Thank you!" }); return; }
    const url = await startClientPayment({
      companyId: client.companyId,
      client,
      kind: "deposit",
      amountCents: deposit.due.remainingCents,
      description: `Deposit: ${deposit.job.title}`,
      jobId,
      baseUrl: getTrustedPublicBaseUrl(req),
    });
    res.json({ url });
  } catch (err: unknown) {
    if (err instanceof PaymentError) { res.status(400).json({ error: err.message }); return; }
    console.error("Portal deposit error:", err);
    res.status(500).json({ error: "We couldn't open the payment page. Please try again." });
  }
});

// The client is back from Stripe. Ask Stripe what happened rather than
// trusting the address bar; the webhook records the same thing on its own.
router.post("/portal/:token/payments/confirm", async (req, res) => {
  try {
    const client = await getClientByToken(req.params.token);
    if (!client) { res.status(404).json({ error: "Portal not found" }); return; }
    const status = await confirmClientPayment(client.companyId, client.id, String(req.body?.sessionId ?? ""));
    if (!status) { res.status(404).json({ error: "Payment not found" }); return; }
    res.json({ status });
  } catch (err: unknown) {
    console.error("Portal payment confirm error:", err);
    res.status(500).json({ error: "We couldn't check the payment yet." });
  }
});

router.post("/portal/:token/invoices/:invoiceId/pay", async (req, res) => {
  try {
    const client = await getClientByToken(req.params.token);
    if (!client) { res.status(404).json({ error: "Portal not found" }); return; }

    const invoiceId = parseInt(req.params.invoiceId);
    const [invoice] = await db
      .select()
      .from(invoicesTable)
      .where(and(eq(invoicesTable.id, invoiceId), eq(invoicesTable.clientId, client.id)));

    if (!invoice) { res.status(404).json({ error: "Invoice not found" }); return; }

    const { milestoneIndex } = req.body;
    let amountCents: number;
    let description: string;

    const milestones = (invoice.paymentMilestones as PaymentMilestone[]) || [];

    if (invoice.paymentScheduleType === "deposit_schedule" && milestones.length > 0) {
      // Deposit-schedule invoices: always require a milestoneIndex; never allow full-balance charge
      if (milestoneIndex === undefined) {
        res.status(400).json({ error: "milestoneIndex is required for deposit-schedule invoices" });
        return;
      }
      const milestone = milestones[milestoneIndex];
      if (!milestone) { res.status(400).json({ error: "Milestone not found" }); return; }
      if (milestone.paid) { res.status(400).json({ error: "Milestone already paid" }); return; }
      // Enforce strict ordering: only the first unpaid milestone is payable
      const firstUnpaidIndex = milestones.findIndex((m) => !m.paid);
      if (milestoneIndex !== firstUnpaidIndex) {
        res.status(400).json({ error: "Previous milestone must be paid first" });
        return;
      }
      amountCents = Math.round(parseFloat(String(milestone.amount)) * 100);
      description = `${invoice.title} – ${milestone.label}`;
    } else {
      const balance = parseFloat(invoice.balance as string);
      if (balance <= 0) { res.status(400).json({ error: "No balance due" }); return; }
      amountCents = Math.round(balance * 100);
      description = invoice.title;
    }

    if (amountCents < 50) { res.status(400).json({ error: "Amount too small" }); return; }

    // Never ask for more than is still owed once deposits are counted.
    amountCents = Math.min(amountCents, await invoiceOwedCents(invoice));
    const url = await startClientPayment({
      companyId: client.companyId,
      client,
      kind: "invoice",
      amountCents,
      description,
      invoiceId: invoice.id,
      milestoneIndex: milestoneIndex ?? null,
      baseUrl: getTrustedPublicBaseUrl(req),
    });
    res.json({ url });
  } catch (err: unknown) {
    if (err instanceof PaymentError) { res.status(400).json({ error: err.message }); return; }
    console.error("Portal pay error:", err);
    res.status(500).json({ error: "We couldn't open the payment page. Please try again." });
  }
});

router.post("/portal/:token/invoices/:invoiceId/sign", async (req, res) => {
  try {
    const client = await getClientByToken(req.params.token);
    if (!client) { res.status(404).json({ error: "Portal not found" }); return; }

    const invoiceId = parseInt(req.params.invoiceId);
    const [invoice] = await db
      .select()
      .from(invoicesTable)
      .where(and(eq(invoicesTable.id, invoiceId), eq(invoicesTable.clientId, client.id)));

    if (!invoice) { res.status(404).json({ error: "Invoice not found" }); return; }

    const { attachmentIndex, signatureData, signerName } = req.body;
    if (!signatureData) { res.status(400).json({ error: "Signature data required" }); return; }
    if (typeof signatureData !== "string") { res.status(400).json({ error: "Signature data must be a string" }); return; }
    // Limit signature payload to ~500KB (base64 canvas data URI)
    if (signatureData.length > 512_000) { res.status(413).json({ error: "Signature data too large" }); return; }

    const attachments: InvoiceAttachment[] = [...((invoice.attachments as InvoiceAttachment[]) || [])];
    if (attachmentIndex === undefined || !attachments[attachmentIndex]) {
      res.status(400).json({ error: "Attachment not found" });
      return;
    }

    attachments[attachmentIndex] = {
      ...attachments[attachmentIndex],
      signatureData,
      signerName: signerName || `${client.firstName} ${client.lastName}`,
      signedAt: new Date().toISOString(),
    };

    await db
      .update(invoicesTable)
      .set({ attachments, updatedAt: new Date() })
      .where(eq(invoicesTable.id, invoiceId));

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to save signature" });
  }
});

function formatInvoice(invoice: Invoice) {
  return {
    ...invoice,
    subtotal: invoice.subtotal ? String(invoice.subtotal) : "0",
    taxRate: invoice.taxRate ? String(invoice.taxRate) : "0",
    taxAmount: invoice.taxAmount ? String(invoice.taxAmount) : "0",
    total: invoice.total ? String(invoice.total) : "0",
    amountPaid: invoice.amountPaid ? String(invoice.amountPaid) : "0",
    balance: invoice.balance ? String(invoice.balance) : "0",
    createdAt: invoice.createdAt instanceof Date ? invoice.createdAt.toISOString() : invoice.createdAt,
    updatedAt: invoice.updatedAt instanceof Date ? invoice.updatedAt.toISOString() : invoice.updatedAt,
  };
}

export default router;
