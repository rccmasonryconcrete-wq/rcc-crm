import {
  db,
  invoicesTable,
  clientsTable,
  companiesTable,
  notificationsTable,
} from "@workspace/db";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { sendOutlookEmail } from "./outlookClient";
import { paymentReminderEmail } from "../routes/reminders";
import { getCompanyIdentity } from "./companyIdentity";

// Default number of days a "sent" or "partial" invoice can sit without any
// payment activity before the team gets an in-app alert. Overridable via the
// UNPAID_INVOICE_ALERT_DAYS environment variable (must be a positive integer).
const DEFAULT_UNPAID_INVOICE_ALERT_DAYS = 14;

export function unpaidInvoiceAlertDays(): number {
  const raw = Number(process.env.UNPAID_INVOICE_ALERT_DAYS);
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_UNPAID_INVOICE_ALERT_DAYS;
}

// Subtract `days` from a YYYY-MM-DD date string and return YYYY-MM-DD. Uses
// UTC noon to stay clear of DST edges (same approach as the job-reminder
// sweep's addDaysToDate).
function subtractDays(date: string, days: number): string {
  const dt = new Date(date + "T12:00:00Z");
  dt.setUTCDate(dt.getUTCDate() - days);
  return dt.toISOString().slice(0, 10);
}

// Daily sweep: flag "sent"/"partial" invoices that have had no activity for
// the configured threshold. Any payment (or edit) bumps the invoice's
// updated_at — the same column the send action stamps — so an invoice whose
// Eastern-local updated_at date is on or before today-threshold has sat
// untouched (and unpaid) for at least that many days.
//
// For each stale invoice, two things happen:
//
// 1. ONE company-level admin notification that deep-links to the invoice
//    (relatedType "invoice" → /invoices/:id in the bell). Dedup follows the
//    select-then-insert pattern used by the no-email job-reminder alerts,
//    keyed on (companyId, type, relatedType, relatedId), so repeated daily
//    runs never stack a second alert for the same invoice.
//
// 2. If the company's payment-reminder toggle is on and the invoice hasn't
//    been reminded yet (payment_reminder_sent_at IS NULL), the client is
//    emailed a polite payment reminder — the same client-facing template the
//    manual "Send reminder" button uses. The stamp is written only AFTER a
//    successful send (mirroring sendAutoJobReminders) so transient mail
//    failures retry on the next daily sweep. Clients with no email on file
//    are skipped, but the skip is surfaced as a deduped
//    "payment_reminder_no_email" admin notification (job_reminder_no_email
//    pattern) that deep-links to the client record.
//
// Marking the invoice paid or recording a payment moves it out of
// sent/partial (or bumps updated_at), so resolved invoices drop out of the
// sweep on their own.
//
// `today` is the company-local Eastern YYYY-MM-DD date (see scheduler.ts).
export async function sweepUnpaidInvoiceAlerts(
  today: string,
): Promise<{
  created: number;
  considered: number;
  emailed: number;
  emailFailed: number;
  emailSkippedNoEmail: number;
}> {
  // Join companies so we can apply per-company overdue thresholds in SQL
  // and read the payment-reminder toggle per invoice row without a second
  // round-trip. The COALESCE falls back to the global env/default so
  // companies that haven't set their own value behave as before.
  const staleInvoices = await db
    .select({
      id: invoicesTable.id,
      companyId: invoicesTable.companyId,
      invoiceNumber: invoicesTable.invoiceNumber,
      title: invoicesTable.title,
      status: invoicesTable.status,
      balance: invoicesTable.balance,
      dueDate: invoicesTable.dueDate,
      paymentReminderSentAt: invoicesTable.paymentReminderSentAt,
      clientId: invoicesTable.clientId,
      clientFirstName: clientsTable.firstName,
      clientLastName: clientsTable.lastName,
      clientEmail: clientsTable.email,
      paymentReminderEmailEnabled: companiesTable.paymentReminderEmailEnabled,
      companyOverdueDays: companiesTable.overdueInvoiceDays,
    })
    .from(invoicesTable)
    .leftJoin(clientsTable, eq(clientsTable.id, invoicesTable.clientId))
    .innerJoin(companiesTable, eq(companiesTable.id, invoicesTable.companyId))
    .where(
      and(
        inArray(invoicesTable.status, ["sent", "partial"]),
        // Use each company's own overdue_invoice_days threshold. The COALESCE
        // falls back to the env-configured global default (not the hardcoded
        // literal 14) so deployments using UNPAID_INVOICE_ALERT_DAYS are
        // respected even if a company row has a NULL value.
        sql`(${invoicesTable.updatedAt} AT TIME ZONE 'America/New_York')::date <= (now() AT TIME ZONE 'America/New_York')::date - COALESCE(${companiesTable.overdueInvoiceDays}, ${unpaidInvoiceAlertDays()})::int`,
      ),
    );

  let created = 0;
  let emailed = 0;
  let emailFailed = 0;
  let emailSkippedNoEmail = 0;
  for (const invoice of staleInvoices) {
    const thresholdDays = invoice.companyOverdueDays ?? unpaidInvoiceAlertDays();
    const clientName =
      [invoice.clientFirstName, invoice.clientLastName].filter(Boolean).join(" ") || "the client";
    try {
      const [existing] = await db
        .select({ id: notificationsTable.id })
        .from(notificationsTable)
        .where(
          and(
            eq(notificationsTable.companyId, invoice.companyId),
            eq(notificationsTable.type, "invoice_unpaid_overdue"),
            eq(notificationsTable.relatedType, "invoice"),
            eq(notificationsTable.relatedId, invoice.id),
          ),
        );
      if (!existing) {
        const balance = Number(invoice.balance ?? 0);
        const balanceText =
          Number.isFinite(balance) && balance > 0 ? ` ($${balance.toFixed(2)} outstanding)` : "";
        const statusText = invoice.status === "partial" ? "partially paid" : "sent";

        await db.insert(notificationsTable).values({
          companyId: invoice.companyId,
          type: "invoice_unpaid_overdue",
          title: `Invoice ${invoice.invoiceNumber} unpaid for ${thresholdDays}+ days`,
          message: `Invoice ${invoice.invoiceNumber} for ${clientName} was ${statusText} over ${thresholdDays} days ago with no payment since${balanceText}. Follow up before it slips through.`,
          relatedType: "invoice",
          relatedId: invoice.id,
        });
        created++;
      }
    } catch (err) {
      // Best-effort per invoice — one bad row must not abort the whole sweep.
      console.error(`[UnpaidInvoiceAlerts] Failed to alert for invoice ${invoice.id}:`, err);
    }

    // Client payment-reminder email. Deliberately OUTSIDE the notification
    // dedup gate above: on later sweeps the admin alert already exists, but
    // a reminder that previously failed (or was blocked by a missing email
    // that has since been added) must still get its retry.
    if (invoice.paymentReminderSentAt) continue;
    if (!invoice.paymentReminderEmailEnabled) continue;

    const email = (invoice.clientEmail ?? "").trim();
    if (!email) {
      emailSkippedNoEmail++;
      try {
        await notifyMissingClientEmailForInvoice(invoice, thresholdDays);
      } catch (notifyErr) {
        console.error(
          `[UnpaidInvoiceAlerts] Failed to create no-email notification for invoice ${invoice.id}:`,
          notifyErr,
        );
      }
      continue;
    }

    try {
      const isOverdue = !!invoice.dueDate && invoice.dueDate < today;
      // Sweep spans ALL companies — brand each reminder per invoice owner.
      const identity = await getCompanyIdentity(invoice.companyId);
      await sendOutlookEmail({
        to: email,
        subject: `${isOverdue ? "OVERDUE" : "Payment Reminder"}: Invoice #${invoice.invoiceNumber} — $${Number(invoice.balance ?? 0).toFixed(2)} due`,
        html: paymentReminderEmail({
          clientFirstName: invoice.clientFirstName ?? "there",
          invoiceNumber: invoice.invoiceNumber,
          invoiceTitle: invoice.title,
          balance: invoice.balance,
          dueDate: invoice.dueDate,
          isOverdue,
          companyName: identity.name,
          companyPhone: identity.phone,
        }),
        companyId: invoice.companyId,
      });
      // Stamp AFTER a successful send so a transient mail failure retries on
      // the next daily sweep instead of silently never reminding the client.
      await db
        .update(invoicesTable)
        .set({ paymentReminderSentAt: new Date() })
        .where(eq(invoicesTable.id, invoice.id));
      emailed++;
    } catch (err) {
      console.error(
        `[UnpaidInvoiceAlerts] Payment reminder email failed for invoice ${invoice.id} (${email}):`,
        err,
      );
      emailFailed++;
    }
  }

  return { created, considered: staleInvoices.length, emailed, emailFailed, emailSkippedNoEmail };
}

// Today's date (YYYY-MM-DD) in Eastern time — the same company-local "today"
// the daily sweeps use (see scheduler.ts).
function todayInEastern(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

// Called when an admin saves an email onto a client that previously had none
// (PUT /clients/:id) — the payment-reminder mirror of the job-reminder
// catch-up in routes/reminders.ts (handleClientEmailAdded). Two
// responsibilities:
//
// 1. Resolve the outstanding "payment_reminder_no_email" admin notifications
//    for this client — the problem they flag no longer exists, so they're
//    marked read AND completed (COALESCE keeps existing timestamps intact).
//
// 2. Catch-up reminder send: the daily sweep already retries invoices whose
//    payment_reminder_sent_at is still NULL, but that means waiting until the
//    NEXT daily run. Send the pending reminder now for any of this client's
//    stale sent/partial invoices (same staleness cutoff as the sweep) that
//    haven't been reminded yet, honoring the company's payment-reminder
//    toggle. The stamp is written only AFTER a successful send, mirroring the
//    sweep, so a transient failure still retries on the next daily run.
//
// Best-effort by design: callers invoke this after the client row is already
// saved, so failures here must never fail the client update itself.
export async function handleClientEmailAddedForInvoices(
  client: {
    id: number;
    companyId: number;
    email: string;
    firstName: string | null;
  },
  today: string = todayInEastern(),
): Promise<{ sent: number; failed: number }> {
  // 1. Mark this client's open no-email payment alerts read + completed.
  await db
    .update(notificationsTable)
    .set({
      readAt: sql`COALESCE(${notificationsTable.readAt}, NOW())`,
      completedAt: sql`COALESCE(${notificationsTable.completedAt}, NOW())`,
    })
    .where(
      and(
        eq(notificationsTable.companyId, client.companyId),
        eq(notificationsTable.type, "payment_reminder_no_email"),
        eq(notificationsTable.relatedType, "client"),
        eq(notificationsTable.relatedId, client.id),
        or(isNull(notificationsTable.readAt), isNull(notificationsTable.completedAt)),
      ),
    );

  // 2. Catch-up send, gated on the company's client payment-reminder toggle.
  // Also read overdueInvoiceDays so the staleness cutoff matches the sweep.
  const [company] = await db
    .select({
      paymentReminderEmailEnabled: companiesTable.paymentReminderEmailEnabled,
      overdueInvoiceDays: companiesTable.overdueInvoiceDays,
    })
    .from(companiesTable)
    .where(eq(companiesTable.id, client.companyId));
  if (!company?.paymentReminderEmailEnabled) return { sent: 0, failed: 0 };

  const companyThreshold = company.overdueInvoiceDays ?? unpaidInvoiceAlertDays();
  const cutoff = subtractDays(today, companyThreshold);
  const pendingInvoices = await db
    .select({
      id: invoicesTable.id,
      companyId: invoicesTable.companyId,
      invoiceNumber: invoicesTable.invoiceNumber,
      title: invoicesTable.title,
      balance: invoicesTable.balance,
      dueDate: invoicesTable.dueDate,
    })
    .from(invoicesTable)
    .where(
      and(
        eq(invoicesTable.companyId, client.companyId),
        eq(invoicesTable.clientId, client.id),
        inArray(invoicesTable.status, ["sent", "partial"]),
        isNull(invoicesTable.paymentReminderSentAt),
        // Same Eastern-local staleness cutoff as the daily sweep, so this
        // only sends reminders the sweep itself would have sent had the
        // email been on file.
        sql`(${invoicesTable.updatedAt} AT TIME ZONE 'America/New_York')::date <= ${cutoff}::date`,
      ),
    );

  let sent = 0;
  let failed = 0;
  const identity = await getCompanyIdentity(client.companyId);
  for (const invoice of pendingInvoices) {
    try {
      const isOverdue = !!invoice.dueDate && invoice.dueDate < today;
      await sendOutlookEmail({
        to: client.email,
        subject: `${isOverdue ? "OVERDUE" : "Payment Reminder"}: Invoice #${invoice.invoiceNumber} — $${Number(invoice.balance ?? 0).toFixed(2)} due`,
        html: paymentReminderEmail({
          clientFirstName: client.firstName ?? "there",
          invoiceNumber: invoice.invoiceNumber,
          invoiceTitle: invoice.title,
          balance: invoice.balance,
          dueDate: invoice.dueDate,
          isOverdue,
          companyName: identity.name,
          companyPhone: identity.phone,
        }),
        companyId: invoice.companyId,
      });
      // Stamp AFTER a successful send (same contract as the daily sweep).
      await db
        .update(invoicesTable)
        .set({ paymentReminderSentAt: new Date() })
        .where(eq(invoicesTable.id, invoice.id));
      sent++;
    } catch (err) {
      console.error(
        `[UnpaidInvoiceAlerts] Catch-up payment reminder failed for invoice ${invoice.id} (${client.email}):`,
        err,
      );
      failed++;
    }
  }
  return { sent, failed };
}

// Raise a company-level admin notification for a stale invoice whose client
// has no email on file (so the automated payment reminder could not be
// sent). Mirrors the job_reminder_no_email pattern: relatedType/relatedId
// point at the client record so the bell deep-links to the Clients page
// where the missing email can be added, the title is deterministic, and the
// insert is gated on an exact-match lookup so repeated sweeps never stack
// duplicates.
async function notifyMissingClientEmailForInvoice(
  invoice: {
    id: number;
    companyId: number;
    invoiceNumber: string;
    clientId: number | null;
    clientFirstName: string | null;
    clientLastName: string | null;
  },
  thresholdDays: number,
): Promise<void> {
  if (!invoice.clientId) return;
  const clientName =
    [invoice.clientFirstName, invoice.clientLastName].filter(Boolean).join(" ") || "The client";
  const title = `Invoice ${invoice.invoiceNumber} is overdue — client has no email`;

  const [existing] = await db
    .select({ id: notificationsTable.id })
    .from(notificationsTable)
    .where(
      and(
        eq(notificationsTable.companyId, invoice.companyId),
        eq(notificationsTable.type, "payment_reminder_no_email"),
        eq(notificationsTable.relatedType, "client"),
        eq(notificationsTable.relatedId, invoice.clientId),
        eq(notificationsTable.title, title),
      ),
    );
  if (existing) return;

  await db.insert(notificationsTable).values({
    companyId: invoice.companyId,
    type: "payment_reminder_no_email",
    title,
    message: `${clientName} has no email on file, so the automated payment reminder for invoice ${invoice.invoiceNumber} (unpaid ${thresholdDays}+ days) was not sent. Call them about the balance or add their email to the client record.`,
    relatedType: "client",
    relatedId: invoice.clientId,
  });
  console.log(
    `[UnpaidInvoiceAlerts] No client email for invoice ${invoice.id} (${invoice.invoiceNumber}) — notified admins of company ${invoice.companyId}`,
  );
}
