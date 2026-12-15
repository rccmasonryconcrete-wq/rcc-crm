import { Router, type IRouter } from "express";
import { db, scheduleTable, invoicesTable, clientsTable, jobsTable, companiesTable, notificationsTable } from "@workspace/db";
import { eq, gte, lte, and, or, sql, ne, isNull, isNotNull, inArray } from "drizzle-orm";
import { sendOutlookEmail } from "../lib/outlookClient";
import { getCompanyIdentity } from "../lib/companyIdentity";

function escapeReminderHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const router: IRouter = Router();

// Default number of days before a job's scheduled start date that the
// automatic client appointment reminder fires. Each company can override
// this (or disable the reminder entirely) via its
// auto_job_reminder_enabled / auto_job_reminder_lead_days settings.
const DEFAULT_AUTO_JOB_REMINDER_LEAD_DAYS = 2;

// Add `days` to a YYYY-MM-DD date string and return the result as YYYY-MM-DD.
// Uses UTC noon to stay clear of any DST/timezone edge that could shift the
// calendar day. Job start_date is stored as a plain YYYY-MM-DD string.
function addDaysToDate(date: string, days: number): string {
  const dt = new Date(date + "T12:00:00Z");
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

// Automatic client appointment reminder sweep. Given the company-local
// "today" (YYYY-MM-DD, Eastern — see scheduler.ts), finds every active job
// whose start date falls within the company's reminder window (today through
// AUTO_JOB_REMINDER_LEAD_DAYS days out) and emails each client the same
// client-facing reminder the manual "Send reminder" button uses. The whole
// window is considered — not just the exact lead-day date — so a day the
// server slept through (autoscale) can't permanently skip a job's reminder;
// the next run catches it while the reminder is still useful. Only jobs
// whose `auto_reminder_sent_at` is still NULL are considered, and the column
// is stamped after a successful send, so a job never gets a duplicate
// auto-reminder across repeated or catch-up runs. Jobs with
// no client email on file are skipped (no email goes out), but the skip is
// surfaced to the company's admins as an in-app "job_reminder_no_email"
// notification so someone can call the client or add the email in time —
// deduped so repeated sweeps don't re-notify for the same job. Cancelled/
// completed and archived jobs are excluded. Returns a { sent, failed,
// considered } summary matching the other daily sweep helpers.
export async function sendAutoJobReminders(
  today: string,
): Promise<{ sent: number; failed: number; considered: number }> {
  // Per-company reminder settings. Companies with the reminder switched off
  // are excluded entirely — no client emails go out for their jobs. Each
  // enabled company gets its own target date from its configured lead time.
  const companies = await db
    .select({
      id: companiesTable.id,
      autoJobReminderEnabled: companiesTable.autoJobReminderEnabled,
      autoJobReminderLeadDays: companiesTable.autoJobReminderLeadDays,
    })
    .from(companiesTable);

  // Group enabled companies by their effective lead time so companies that
  // share a lead time are swept with a single query.
  const companyIdsByTargetDate = new Map<string, number[]>();
  for (const company of companies) {
    if (!company.autoJobReminderEnabled) continue;
    const leadDays = company.autoJobReminderLeadDays ?? DEFAULT_AUTO_JOB_REMINDER_LEAD_DAYS;
    const targetDate = addDaysToDate(today, leadDays);
    const ids = companyIdsByTargetDate.get(targetDate) ?? [];
    ids.push(company.id);
    companyIdsByTargetDate.set(targetDate, ids);
  }

  let sent = 0;
  let failed = 0;
  let considered = 0;

  for (const [targetDate, companyIds] of companyIdsByTargetDate) {
    const dueJobs = await db
      .select({
        id: jobsTable.id,
        title: jobsTable.title,
        companyId: jobsTable.companyId,
        clientId: jobsTable.clientId,
        startDate: jobsTable.startDate,
        address: jobsTable.address,
        city: jobsTable.city,
        state: jobsTable.state,
        crew: jobsTable.crew,
        clientFirstName: clientsTable.firstName,
        clientLastName: clientsTable.lastName,
        clientEmail: clientsTable.email,
      })
      .from(jobsTable)
      .leftJoin(clientsTable, eq(clientsTable.id, jobsTable.clientId))
      .where(
        and(
          inArray(jobsTable.companyId, companyIds),
          // Whole reminder window, not just the exact lead-day date, so a
          // missed sweep day catches up instead of skipping jobs forever.
          gte(jobsTable.startDate, today),
          lte(jobsTable.startDate, targetDate),
          isNull(jobsTable.autoReminderSentAt),
          isNull(jobsTable.archivedAt),
          isNotNull(jobsTable.clientId),
          sql`${jobsTable.status} NOT IN ('completed', 'cancelled')`,
        ),
      );

    considered += dueJobs.length;
    for (const job of dueJobs) {
      const email = (job.clientEmail ?? "").trim();
      // No client email on file — the reminder can't be sent (not counted as
      // a failure), but the skip must not be invisible: raise an in-app
      // notification so an admin can call the client or add the email before
      // the start date. Best-effort — a notification error never breaks the
      // sweep.
      if (!email) {
        try {
          await notifyMissingClientEmail(job, targetDate);
        } catch (notifyErr) {
          console.error(
            `[Reminders] Failed to create no-email notification for job ${job.id}:`,
            notifyErr,
          );
        }
        continue;
      }

      const address = [job.address, job.city, job.state].filter(Boolean).join(", ") || null;
      try {
        const identity = await getCompanyIdentity(job.companyId);
        await sendOutlookEmail({
          to: email,
          subject: `Reminder: Your job "${job.title}" is coming up on ${job.startDate}`,
          html: jobReminderEmail({
            clientFirstName: job.clientFirstName ?? "there",
            jobTitle: job.title,
            date: job.startDate ?? targetDate,
            address,
            crew: job.crew,
            companyName: identity.name,
            companyPhone: identity.phone,
          }),
          companyId: job.companyId,
        });
        // Stamp AFTER a successful send so a transient mail failure retries on
        // the next daily sweep instead of silently never reminding the client.
        await db
          .update(jobsTable)
          .set({ autoReminderSentAt: new Date() })
          .where(eq(jobsTable.id, job.id));
        sent++;
      } catch (err) {
        console.error(`[Reminders] Auto job reminder failed for job ${job.id} (${email}):`, err);
        failed++;
      }
    }
  }

  return { sent, failed, considered };
}

// Raise a company-level admin notification for a due job whose client has no
// email on file (so the automatic appointment reminder could not be sent).
// relatedType/relatedId point at the client record so the notification bell
// deep-links to the Clients page where the missing email can be added. The
// title is deterministic for a given job + start date, and the insert is
// gated on an exact-match lookup, so repeated sweeps (or a same-day re-run)
// never stack duplicate notifications for the same job.
async function notifyMissingClientEmail(
  job: {
    id: number;
    title: string;
    companyId: number;
    clientId: number | null;
    startDate: string | null;
    clientFirstName: string | null;
    clientLastName: string | null;
  },
  targetDate: string,
): Promise<void> {
  if (!job.clientId) return;
  const clientName =
    [job.clientFirstName, job.clientLastName].filter(Boolean).join(" ") || "The client";
  const startDate = job.startDate ?? targetDate;
  const title = `Job "${job.title}" starts ${startDate} — client has no email`;

  const [existing] = await db
    .select({ id: notificationsTable.id })
    .from(notificationsTable)
    .where(
      and(
        eq(notificationsTable.companyId, job.companyId),
        eq(notificationsTable.type, "job_reminder_no_email"),
        eq(notificationsTable.relatedType, "client"),
        eq(notificationsTable.relatedId, job.clientId),
        eq(notificationsTable.title, title),
      ),
    );
  if (existing) return;

  await db.insert(notificationsTable).values({
    companyId: job.companyId,
    type: "job_reminder_no_email",
    title,
    message: `${clientName} has no email on file, so the automatic appointment reminder was not sent. Call them about the ${startDate} start or add their email to the client record.`,
    relatedType: "client",
    relatedId: job.clientId,
  });
  console.log(
    `[Reminders] No client email for job ${job.id} ("${job.title}") — notified admins of company ${job.companyId}`,
  );
}

// Today's date (YYYY-MM-DD) in Eastern time — the same company-local "today"
// the daily sweeps use (see scheduler.ts). en-CA formats as YYYY-MM-DD,
// matching how job start_date is stored.
function todayInEastern(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

// Called when an admin saves an email onto a client that previously had none
// (PUT /clients/:id). Two responsibilities:
//
// 1. Resolve the outstanding "job_reminder_no_email" admin notifications for
//    this client — the problem they flag no longer exists, so they're marked
//    read AND completed (COALESCE keeps any existing timestamps intact).
//
// 2. Catch-up reminder send: the daily sweep only matches jobs whose start
//    date is EXACTLY today+leadDays, so a job already inside the reminder
//    window when the email is added would never get its reminder. Send it
//    now for any of this client's active jobs starting between today and
//    today+leadDays that haven't been reminded yet (auto_reminder_sent_at
//    IS NULL), honoring the company's auto-reminder toggle. The marker is
//    stamped only after a successful send, mirroring the sweep.
//
// Best-effort by design: callers invoke this after the client row is already
// saved, so failures here must never fail the client update itself.
export async function handleClientEmailAdded(
  client: {
    id: number;
    companyId: number;
    email: string;
    firstName: string | null;
    lastName: string | null;
  },
  today: string = todayInEastern(),
): Promise<{ sent: number; failed: number }> {
  // 1. Mark this client's open no-email alerts read + completed.
  await db
    .update(notificationsTable)
    .set({
      readAt: sql`COALESCE(${notificationsTable.readAt}, NOW())`,
      completedAt: sql`COALESCE(${notificationsTable.completedAt}, NOW())`,
    })
    .where(
      and(
        eq(notificationsTable.companyId, client.companyId),
        eq(notificationsTable.type, "job_reminder_no_email"),
        eq(notificationsTable.relatedType, "client"),
        eq(notificationsTable.relatedId, client.id),
        or(isNull(notificationsTable.readAt), isNull(notificationsTable.completedAt)),
      ),
    );

  // 2. Catch-up send for jobs already inside the reminder window.
  const [company] = await db
    .select({
      autoJobReminderEnabled: companiesTable.autoJobReminderEnabled,
      autoJobReminderLeadDays: companiesTable.autoJobReminderLeadDays,
    })
    .from(companiesTable)
    .where(eq(companiesTable.id, client.companyId));
  if (!company?.autoJobReminderEnabled) return { sent: 0, failed: 0 };

  const leadDays = company.autoJobReminderLeadDays ?? DEFAULT_AUTO_JOB_REMINDER_LEAD_DAYS;
  const windowEnd = addDaysToDate(today, leadDays);

  const dueJobs = await db
    .select({
      id: jobsTable.id,
      title: jobsTable.title,
      companyId: jobsTable.companyId,
      startDate: jobsTable.startDate,
      address: jobsTable.address,
      city: jobsTable.city,
      state: jobsTable.state,
      crew: jobsTable.crew,
    })
    .from(jobsTable)
    .where(
      and(
        eq(jobsTable.companyId, client.companyId),
        eq(jobsTable.clientId, client.id),
        gte(jobsTable.startDate, today),
        lte(jobsTable.startDate, windowEnd),
        isNull(jobsTable.autoReminderSentAt),
        isNull(jobsTable.archivedAt),
        sql`${jobsTable.status} NOT IN ('completed', 'cancelled')`,
      ),
    );

  let sent = 0;
  let failed = 0;
  const identity = await getCompanyIdentity(client.companyId);
  for (const job of dueJobs) {
    const address = [job.address, job.city, job.state].filter(Boolean).join(", ") || null;
    try {
      await sendOutlookEmail({
        to: client.email,
        subject: `Reminder: Your job "${job.title}" is coming up on ${job.startDate}`,
        html: jobReminderEmail({
          clientFirstName: client.firstName ?? "there",
          jobTitle: job.title,
          date: job.startDate ?? today,
          address,
          crew: job.crew,
          companyName: identity.name,
            companyPhone: identity.phone,
        }),
        companyId: job.companyId,
      });
      // Stamp AFTER a successful send (same contract as the daily sweep) so
      // a transient failure retries instead of silently never reminding.
      await db
        .update(jobsTable)
        .set({ autoReminderSentAt: new Date() })
        .where(eq(jobsTable.id, job.id));
      sent++;
    } catch (err) {
      console.error(
        `[Reminders] Catch-up reminder failed for job ${job.id} (${client.email}):`,
        err,
      );
      failed++;
    }
  }
  return { sent, failed };
}

function formatCurrency(val: string | number | null | undefined) {
  const n = Number(val ?? 0);
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatDate(d: string) {
  const dt = new Date(d + "T12:00:00Z");
  return dt.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
}

function jobReminderEmail(opts: {
  clientFirstName: string;
  jobTitle: string;
  date: string;
  startTime?: string | null;
  address?: string | null;
  crew?: string | null;
  notes?: string | null;
  companyName: string;
  companyPhone?: string | null;
}) {
  const safeCompany = escapeReminderHtml(opts.companyName);
  const phone = (opts.companyPhone ?? "").trim();
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 0">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.1)">
        <tr><td style="background:#e85d28;padding:24px 32px">
          <h1 style="margin:0;color:#fff;font-size:22px;font-weight:700">${safeCompany}</h1>
          <p style="margin:4px 0 0;color:rgba(255,255,255,.85);font-size:14px">Job Appointment Reminder</p>
        </td></tr>
        <tr><td style="padding:32px">
          <p style="margin:0 0 8px;color:#555;font-size:15px">Hi ${opts.clientFirstName},</p>
          <p style="margin:0 0 24px;color:#555;font-size:15px">This is a friendly reminder about your upcoming job appointment.</p>
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f9f9;border-radius:8px;padding:20px;border:1px solid #eee">
            <tr><td style="padding:6px 0">
              <p style="margin:0;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:.5px">Job</p>
              <p style="margin:4px 0 0;font-size:16px;font-weight:600;color:#1a1a1a">${opts.jobTitle}</p>
            </td></tr>
            <tr><td style="padding:6px 0;border-top:1px solid #eee">
              <p style="margin:0;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:.5px">Date</p>
              <p style="margin:4px 0 0;font-size:15px;color:#1a1a1a">${formatDate(opts.date)}</p>
            </td></tr>
            ${opts.startTime ? `<tr><td style="padding:6px 0;border-top:1px solid #eee">
              <p style="margin:0;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:.5px">Start Time</p>
              <p style="margin:4px 0 0;font-size:15px;color:#1a1a1a">${opts.startTime}</p>
            </td></tr>` : ""}
            ${opts.address ? `<tr><td style="padding:6px 0;border-top:1px solid #eee">
              <p style="margin:0;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:.5px">Location</p>
              <p style="margin:4px 0 0;font-size:15px;color:#1a1a1a">${opts.address}</p>
            </td></tr>` : ""}
            ${opts.crew ? `<tr><td style="padding:6px 0;border-top:1px solid #eee">
              <p style="margin:0;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:.5px">Crew</p>
              <p style="margin:4px 0 0;font-size:15px;color:#1a1a1a">${opts.crew}</p>
            </td></tr>` : ""}
            ${opts.notes ? `<tr><td style="padding:6px 0;border-top:1px solid #eee">
              <p style="margin:0;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:.5px">Notes</p>
              <p style="margin:4px 0 0;font-size:15px;color:#1a1a1a">${opts.notes}</p>
            </td></tr>` : ""}
          </table>
          <p style="margin:24px 0 0;color:#555;font-size:14px">If you have any questions, please don't hesitate to reach out. We look forward to seeing you!</p>${
            phone
              ? `
          <p style="margin:8px 0 0;color:#888;font-size:13px">${escapeReminderHtml(phone)}</p>`
              : ""
          }
        </td></tr>
        <tr><td style="padding:20px 32px;background:#f9f9f9;border-top:1px solid #eee">
          <p style="margin:0;color:#999;font-size:12px;text-align:center">${safeCompany} · This is an automated reminder.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

// Exported so the daily unpaid-invoice sweep (lib/unpaidInvoiceAlerts.ts)
// sends the exact same client-facing payment reminder as the manual
// "Send reminder" button.
export function paymentReminderEmail(opts: {
  clientFirstName: string;
  invoiceNumber: string;
  invoiceTitle: string;
  balance: string | number;
  dueDate?: string | null;
  isOverdue: boolean;
  companyName: string;
  companyPhone?: string | null;
}) {
  const accent = opts.isOverdue ? "#dc2626" : "#e85d28";
  const tag = opts.isOverdue ? "OVERDUE" : "DUE SOON";
  const safeCompany = escapeReminderHtml(opts.companyName);
  const phone = (opts.companyPhone ?? "").trim();
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 0">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.1)">
        <tr><td style="background:${accent};padding:24px 32px">
          <h1 style="margin:0;color:#fff;font-size:22px;font-weight:700">${safeCompany}</h1>
          <p style="margin:4px 0 0;color:rgba(255,255,255,.85);font-size:14px">Payment Reminder — ${tag}</p>
        </td></tr>
        <tr><td style="padding:32px">
          <p style="margin:0 0 8px;color:#555;font-size:15px">Hi ${opts.clientFirstName},</p>
          <p style="margin:0 0 24px;color:#555;font-size:15px">${opts.isOverdue
            ? "Your payment is overdue. Please review the details below and submit payment at your earliest convenience."
            : "This is a friendly reminder that a payment is coming due soon."}</p>
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f9f9;border-radius:8px;padding:20px;border:1px solid #eee">
            <tr><td style="padding:6px 0">
              <p style="margin:0;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:.5px">Invoice</p>
              <p style="margin:4px 0 0;font-size:16px;font-weight:600;color:#1a1a1a">${opts.invoiceTitle}</p>
              <p style="margin:2px 0 0;font-size:13px;color:#888">#${opts.invoiceNumber}</p>
            </td></tr>
            <tr><td style="padding:6px 0;border-top:1px solid #eee">
              <p style="margin:0;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:.5px">Balance Due</p>
              <p style="margin:4px 0 0;font-size:20px;font-weight:700;color:${accent}">${formatCurrency(opts.balance)}</p>
            </td></tr>
            ${opts.dueDate ? `<tr><td style="padding:6px 0;border-top:1px solid #eee">
              <p style="margin:0;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:.5px">Due Date</p>
              <p style="margin:4px 0 0;font-size:15px;color:#1a1a1a">${formatDate(opts.dueDate)}</p>
            </td></tr>` : ""}
          </table>
          <p style="margin:24px 0 0;color:#555;font-size:14px">Please log in to your client portal to view your invoice and submit payment. Thank you!</p>${
            phone
              ? `
          <p style="margin:8px 0 0;color:#888;font-size:13px">${escapeReminderHtml(phone)}</p>`
              : ""
          }
        </td></tr>
        <tr><td style="padding:20px 32px;background:#f9f9f9;border-top:1px solid #eee">
          <p style="margin:0;color:#999;font-size:12px;text-align:center">${safeCompany} · This is an automated reminder.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function adminJobReminderEmail(opts: {
  jobTitle: string;
  date: string;
  startTime?: string | null;
  crew?: string | null;
  clientName: string;
  clientEmail?: string | null;
  clientPhone?: string | null;
  notes?: string | null;
}) {
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 0">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.1)">
        <tr><td style="background:#1a1a2e;padding:24px 32px">
          <h1 style="margin:0;color:#fff;font-size:22px;font-weight:700">RCC CRM — Admin Alert</h1>
          <p style="margin:4px 0 0;color:rgba(255,255,255,.7);font-size:14px">Upcoming Job Reminder</p>
        </td></tr>
        <tr><td style="padding:32px">
          <p style="margin:0 0 24px;color:#555;font-size:15px">You have an upcoming job scheduled:</p>
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f9f9;border-radius:8px;padding:20px;border:1px solid #eee">
            <tr><td style="padding:6px 0"><p style="margin:0;font-size:13px;color:#888;text-transform:uppercase">Job</p><p style="margin:4px 0 0;font-size:16px;font-weight:600;color:#1a1a1a">${opts.jobTitle}</p></td></tr>
            <tr><td style="padding:6px 0;border-top:1px solid #eee"><p style="margin:0;font-size:13px;color:#888;text-transform:uppercase">Date</p><p style="margin:4px 0 0;font-size:15px;color:#1a1a1a">${formatDate(opts.date)}</p></td></tr>
            ${opts.startTime ? `<tr><td style="padding:6px 0;border-top:1px solid #eee"><p style="margin:0;font-size:13px;color:#888;text-transform:uppercase">Start Time</p><p style="margin:4px 0 0;font-size:15px;color:#1a1a1a">${opts.startTime}</p></td></tr>` : ""}
            <tr><td style="padding:6px 0;border-top:1px solid #eee"><p style="margin:0;font-size:13px;color:#888;text-transform:uppercase">Client</p><p style="margin:4px 0 0;font-size:15px;color:#1a1a1a">${opts.clientName}${opts.clientEmail ? ` &lt;${opts.clientEmail}&gt;` : ""}${opts.clientPhone ? ` · ${opts.clientPhone}` : ""}</p></td></tr>
            ${opts.crew ? `<tr><td style="padding:6px 0;border-top:1px solid #eee"><p style="margin:0;font-size:13px;color:#888;text-transform:uppercase">Crew</p><p style="margin:4px 0 0;font-size:15px;color:#1a1a1a">${opts.crew}</p></td></tr>` : ""}
            ${opts.notes ? `<tr><td style="padding:6px 0;border-top:1px solid #eee"><p style="margin:0;font-size:13px;color:#888;text-transform:uppercase">Notes</p><p style="margin:4px 0 0;font-size:15px;color:#1a1a1a">${opts.notes}</p></td></tr>` : ""}
          </table>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function adminPaymentReminderEmail(opts: {
  clientName: string;
  clientEmail?: string | null;
  invoiceNumber: string;
  invoiceTitle: string;
  balance: string | number;
  dueDate?: string | null;
  isOverdue: boolean;
}) {
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 0">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.1)">
        <tr><td style="background:#1a1a2e;padding:24px 32px">
          <h1 style="margin:0;color:#fff;font-size:22px;font-weight:700">RCC CRM — Admin Alert</h1>
          <p style="margin:4px 0 0;color:rgba(255,255,255,.7);font-size:14px">Payment ${opts.isOverdue ? "Overdue" : "Due Soon"}</p>
        </td></tr>
        <tr><td style="padding:32px">
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f9f9;border-radius:8px;padding:20px;border:1px solid #eee">
            <tr><td style="padding:6px 0"><p style="margin:0;font-size:13px;color:#888;text-transform:uppercase">Client</p><p style="margin:4px 0 0;font-size:16px;font-weight:600;color:#1a1a1a">${opts.clientName}${opts.clientEmail ? ` (${opts.clientEmail})` : ""}</p></td></tr>
            <tr><td style="padding:6px 0;border-top:1px solid #eee"><p style="margin:0;font-size:13px;color:#888;text-transform:uppercase">Invoice</p><p style="margin:4px 0 0;font-size:15px;color:#1a1a1a">${opts.invoiceTitle} · #${opts.invoiceNumber}</p></td></tr>
            <tr><td style="padding:6px 0;border-top:1px solid #eee"><p style="margin:0;font-size:13px;color:#888;text-transform:uppercase">Balance Due</p><p style="margin:4px 0 0;font-size:18px;font-weight:700;color:${opts.isOverdue ? "#dc2626" : "#e85d28"}">${formatCurrency(opts.balance)}</p></td></tr>
            ${opts.dueDate ? `<tr><td style="padding:6px 0;border-top:1px solid #eee"><p style="margin:0;font-size:13px;color:#888;text-transform:uppercase">Due Date</p><p style="margin:4px 0 0;font-size:15px;color:#1a1a1a">${formatDate(opts.dueDate)}</p></td></tr>` : ""}
          </table>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

router.get("/reminders", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const today = new Date().toISOString().slice(0, 10);
    const in14 = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);

    const upcomingSchedule = await db
      .select({
        id: scheduleTable.id,
        title: scheduleTable.title,
        date: scheduleTable.date,
        startTime: scheduleTable.startTime,
        endTime: scheduleTable.endTime,
        crew: scheduleTable.crew,
        notes: scheduleTable.notes,
        type: scheduleTable.type,
        jobId: scheduleTable.jobId,
      })
      .from(scheduleTable)
      .where(and(eq(scheduleTable.companyId, companyId), gte(scheduleTable.date, today), lte(scheduleTable.date, in14)))
      .orderBy(scheduleTable.date);

    const scheduleWithClients = await Promise.all(
      upcomingSchedule.map(async (s) => {
        let client = null;
        let job = null;
        if (s.jobId) {
          const [j] = await db
            .select({
              id: jobsTable.id,
              title: jobsTable.title,
              address: jobsTable.address,
              city: jobsTable.city,
              state: jobsTable.state,
              clientId: jobsTable.clientId,
            })
            .from(jobsTable)
            .where(eq(jobsTable.id, s.jobId));
          job = j ?? null;
          if (j) {
            const [c] = await db
              .select({
                id: clientsTable.id,
                firstName: clientsTable.firstName,
                lastName: clientsTable.lastName,
                email: clientsTable.email,
                phone: clientsTable.phone,
              })
              .from(clientsTable)
              .where(eq(clientsTable.id, j.clientId));
            client = c ?? null;
          }
        }
        return { ...s, job, client };
      })
    );

    const dueInvoices = await db
      .select()
      .from(invoicesTable)
      .where(
        and(
          eq(invoicesTable.companyId, companyId),
          sql`${invoicesTable.status} NOT IN ('paid', 'draft')`,
          sql`CAST(${invoicesTable.balance} AS NUMERIC) > 0`
        )
      )
      .orderBy(invoicesTable.dueDate);

    const invoicesWithClients = await Promise.all(
      dueInvoices.map(async (inv) => {
        const [client] = await db
          .select({
            id: clientsTable.id,
            firstName: clientsTable.firstName,
            lastName: clientsTable.lastName,
            email: clientsTable.email,
            phone: clientsTable.phone,
          })
          .from(clientsTable)
          .where(eq(clientsTable.id, inv.clientId));
        const isOverdue = !!inv.dueDate && inv.dueDate < today;
        const isDueSoon = !!inv.dueDate && inv.dueDate >= today && inv.dueDate <= in14;
        return { ...inv, client: client ?? null, isOverdue, isDueSoon };
      })
    );

    const relevantInvoices = invoicesWithClients.filter(i => i.isOverdue || i.isDueSoon);

    res.json({ schedule: scheduleWithClients, invoices: relevantInvoices });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to load reminders" });
  }
});

// POST /reminders/send — send reminder email
router.post("/reminders/send", async (req, res) => {
  try {
    const { type, id, target } = req.body as {
      type: "job" | "invoice";
      id: number;
      target: "admin" | "client" | "both";
    };

    if (!type || !id || !target) {
      res.status(400).json({ error: "type, id, and target are required" });
      return;
    }

    const companyId = req.user?.companyId ?? null;
    if (!companyId) { res.status(401).json({ error: "No company context" }); return; }
    const { getCompanyEmailIdentity } = await import("../lib/companyEmail");
    const identity = await getCompanyEmailIdentity(companyId);
    const adminEmail = identity.email || process.env.ADMIN_EMAIL;
    if ((target === "admin" || target === "both") && !adminEmail) {
      res.status(400).json({ error: "No company email set. Add one in Settings or set ADMIN_EMAIL." });
      return;
    }

    const sent: string[] = [];

    if (type === "job") {
      const [entry] = await db
        .select()
        .from(scheduleTable)
        .where(and(eq(scheduleTable.id, id), eq(scheduleTable.companyId, companyId)));

      if (!entry) { res.status(404).json({ error: "Schedule entry not found" }); return; }

      let client = null;
      let job = null;
      if (entry.jobId) {
        const [j] = await db.select().from(jobsTable).where(eq(jobsTable.id, entry.jobId));
        job = j ?? null;
        if (j) {
          const [c] = await db.select().from(clientsTable).where(eq(clientsTable.id, j.clientId));
          client = c ?? null;
        }
      }

      const address = job ? [job.address, job.city, job.state].filter(Boolean).join(", ") : null;
      const clientName = client ? `${client.firstName} ${client.lastName}` : "Client";

      if ((target === "client" || target === "both") && client?.email) {
        const brand = await getCompanyIdentity(companyId);
        await sendOutlookEmail({
          to: client.email,
          subject: `Reminder: Your job "${entry.title}" is coming up on ${entry.date}`,
          html: jobReminderEmail({
            clientFirstName: client.firstName,
            jobTitle: entry.title,
            date: entry.date,
            startTime: entry.startTime,
            address,
            crew: entry.crew,
            notes: entry.notes,
            companyName: brand.name,
            companyPhone: brand.phone,
          }),
          companyId,
        });
        sent.push(`client (${client.email})`);
      } else if ((target === "client" || target === "both") && !client?.email) {
        res.status(400).json({ error: "Client has no email address on file" });
        return;
      }

      if ((target === "admin" || target === "both") && adminEmail) {
        await sendOutlookEmail({
          to: adminEmail,
          subject: `Upcoming Job: "${entry.title}" on ${entry.date}`,
          html: adminJobReminderEmail({
            jobTitle: entry.title,
            date: entry.date,
            startTime: entry.startTime,
            crew: entry.crew,
            clientName,
            clientEmail: client?.email,
            clientPhone: client?.phone,
            notes: entry.notes,
          }),
          companyId,
        });
        sent.push(`admin (${adminEmail})`);
      }
    } else {
      const [invoice] = await db
        .select()
        .from(invoicesTable)
        .where(and(eq(invoicesTable.id, id), eq(invoicesTable.companyId, companyId)));

      if (!invoice) { res.status(404).json({ error: "Invoice not found" }); return; }

      const [client] = await db
        .select()
        .from(clientsTable)
        .where(eq(clientsTable.id, invoice.clientId));

      if (!client) { res.status(404).json({ error: "Client not found" }); return; }

      const today = new Date().toISOString().slice(0, 10);
      const isOverdue = !!invoice.dueDate && invoice.dueDate < today;

      if ((target === "client" || target === "both") && client.email) {
        const brand = await getCompanyIdentity(companyId);
        await sendOutlookEmail({
          to: client.email,
          subject: `${isOverdue ? "OVERDUE" : "Payment Reminder"}: Invoice #${invoice.invoiceNumber} — ${formatCurrency(invoice.balance)} due`,
          html: paymentReminderEmail({
            clientFirstName: client.firstName,
            invoiceNumber: invoice.invoiceNumber,
            invoiceTitle: invoice.title,
            balance: invoice.balance,
            dueDate: invoice.dueDate,
            isOverdue,
            companyName: brand.name,
            companyPhone: brand.phone,
          }),
          companyId,
        });
        sent.push(`client (${client.email})`);
      } else if ((target === "client" || target === "both") && !client.email) {
        res.status(400).json({ error: "Client has no email address on file" });
        return;
      }

      if ((target === "admin" || target === "both") && adminEmail) {
        await sendOutlookEmail({
          to: adminEmail,
          subject: `${isOverdue ? "⚠️ Overdue" : "Payment Due Soon"}: ${client.firstName} ${client.lastName} — #${invoice.invoiceNumber}`,
          html: adminPaymentReminderEmail({
            clientName: `${client.firstName} ${client.lastName}`,
            clientEmail: client.email,
            invoiceNumber: invoice.invoiceNumber,
            invoiceTitle: invoice.title,
            balance: invoice.balance,
            dueDate: invoice.dueDate,
            isOverdue,
          }),
          companyId,
        });
        sent.push(`admin (${adminEmail})`);
      }
    }

    res.json({ success: true, sent });
  } catch (err) {
    console.error(err);
    const msg = err instanceof Error ? err.message : "Failed to send reminder";
    res.status(500).json({ error: msg });
  }
});

export default router;
