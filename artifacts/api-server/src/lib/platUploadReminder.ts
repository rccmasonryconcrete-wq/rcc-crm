import {
  db,
  signingTokensTable,
  clientsTable,
  estimatesTable,
  jobsTable,
  jobDocumentsTable,
} from "@workspace/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { sendOutlookEmail } from "./outlookClient";
import { getCompanyIdentity } from "./companyIdentity";
import { getPublicAppBaseUrl } from "./taxFormDigest";
import { hasLeadDeletionTombstone } from "./leadTombstones";
import { PLAT_UPLOAD_TOKEN_TYPE, PLAT_OF_SURVEY_CATEGORY } from "./platUpload";

// Default number of days after signing (token creation) with no plat-of-survey
// upload before the customer gets one polite reminder email. Overridable via
// the PLAT_UPLOAD_REMINDER_DAYS environment variable (positive integer).
const DEFAULT_PLAT_UPLOAD_REMINDER_DAYS = 3;

export function platUploadReminderDays(): number {
  const raw = Number(process.env.PLAT_UPLOAD_REMINDER_DAYS);
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_PLAT_UPLOAD_REMINDER_DAYS;
}

// Subtract `days` from a YYYY-MM-DD date string and return YYYY-MM-DD. Uses
// UTC noon to stay clear of DST edges (same approach as the other sweeps).
function subtractDays(date: string, days: number): string {
  const dt = new Date(date + "T12:00:00Z");
  dt.setUTCDate(dt.getUTCDate() - days);
  return dt.toISOString().slice(0, 10);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function reminderEmailHtml(opts: {
  firstName: string;
  uploadUrl: string;
  companyName: string;
  companyPhone?: string | null;
}): string {
  const safeName = escapeHtml(opts.firstName.trim() || "there");
  const safeCompany = escapeHtml(opts.companyName);
  const phone = (opts.companyPhone ?? "").trim();
  return `
    <div style="font-family: Arial, Helvetica, sans-serif; color:#1f2937; line-height:1.6; max-width:560px; margin:0 auto;">
      <p>Hi ${safeName},</p>
      <p>Just a friendly reminder from ${safeCompany} — we're still waiting on a copy of your plat of survey so we can apply for your project's permit.</p>
      <p>A photo or PDF works great. You should have received the plat of survey when you purchased your home.</p>
      <div style="text-align:center; margin:24px 0;">
        <a href="${opts.uploadUrl}" style="display:inline-block;background:#5C1A0B;color:#ffffff;text-decoration:none;padding:14px 32px;border-radius:8px;font-size:15px;font-weight:600;">Upload your plat of survey</a>
      </div>
      <p style="font-size:13px; color:#6b7280;">Or copy this link into your browser:<br/><span style="word-break:break-all; color:#5C1A0B;">${opts.uploadUrl}</span></p>
      <p>If you've already sent it another way, or have any questions, simply reply to this email and we'll take care of it.</p>
      <p>Thank you,<br/><strong>The ${safeCompany} Team</strong></p>${
        phone
          ? `
      <p style="font-size:13px; color:#6b7280; margin:8px 0 0;">${escapeHtml(phone)}</p>`
          : ""
      }
    </div>
  `.trim();
}

/**
 * Daily sweep: for each plat-upload signing token minted N+ days ago whose
 * client still hasn't uploaded a plat of survey, email ONE polite reminder
 * reusing the customer's original token-gated upload link.
 *
 * Dedup: reminder_sent_at on the token is stamped only after a successful
 * send and every run filters on `reminder_sent_at IS NULL`, so the reminder
 * can never send twice — a failed send is retried on the next run.
 *
 * Skips: clients with no email on file, clients whose lead was intentionally
 * deleted (lead deletion tombstones), and tokens whose client already has a
 * "plat-of-survey" job document on any of their jobs.
 *
 * `today` is the company-local Eastern YYYY-MM-DD date (see scheduler.ts).
 */
export async function sweepPlatUploadReminders(
  today: string,
): Promise<{ sent: number; failed: number; considered: number }> {
  const days = platUploadReminderDays();
  const cutoff = subtractDays(today, days);
  const baseUrl = getPublicAppBaseUrl();
  if (!baseUrl) {
    console.warn("[PlatUploadReminder] No public base URL available; skipping sweep.");
    return { sent: 0, failed: 0, considered: 0 };
  }

  // Candidate tokens: plat-upload links minted on or before the cutoff
  // (Eastern-local calendar date, matching the other date-driven sweeps)
  // that have never been reminded.
  const candidates = await db
    .select({
      id: signingTokensTable.id,
      token: signingTokensTable.token,
      companyId: signingTokensTable.companyId,
      clientId: signingTokensTable.clientId,
      estimateId: signingTokensTable.documentId,
      clientFirstName: clientsTable.firstName,
      clientEmail: clientsTable.email,
      clientPhone: clientsTable.phone,
      estimateNumber: estimatesTable.estimateNumber,
    })
    .from(signingTokensTable)
    .leftJoin(clientsTable, eq(clientsTable.id, signingTokensTable.clientId))
    .leftJoin(estimatesTable, eq(estimatesTable.id, signingTokensTable.documentId))
    .where(
      and(
        eq(signingTokensTable.documentType, PLAT_UPLOAD_TOKEN_TYPE),
        isNull(signingTokensTable.reminderSentAt),
        sql`(${signingTokensTable.createdAt} AT TIME ZONE 'America/New_York')::date <= ${cutoff}::date`,
      ),
    );

  let sent = 0;
  let failed = 0;
  for (const cand of candidates) {
    try {
      // Skip silently when the client has no email — nothing to send to.
      // (The signing flow already raises the shared no-email admin alert.)
      const email = (cand.clientEmail ?? "").trim();
      if (!email) continue;

      // Already uploaded? Check for a "plat-of-survey" document on the job
      // this token belongs to. The token is estimate-scoped, so mirror the
      // upload endpoint's binding: jobs created by ensureJobForLead for the
      // signed quote are titled `RCC #<estimateNumber> — <name>`. Scoping by
      // that title means a repeat customer's old plat doc on a *different*
      // job never suppresses the reminder for this new permit job. When the
      // quote has no estimate number the title can't pin the job, so fall
      // back to the client's jobs (matching the upload endpoint's own
      // single-open-job fallback).
      const uploadedConds = [
        eq(jobDocumentsTable.category, PLAT_OF_SURVEY_CATEGORY),
        eq(jobsTable.companyId, cand.companyId),
        eq(jobsTable.clientId, cand.clientId),
      ];
      const estimateNumber = (cand.estimateNumber ?? "").trim();
      if (estimateNumber) {
        uploadedConds.push(sql`(${jobsTable.title} LIKE ${"RCC #" + estimateNumber + " %"} OR ${jobsTable.title} LIKE ${"#" + estimateNumber + " %"})`);
      }
      const uploaded = await db
        .select({ id: jobDocumentsTable.id })
        .from(jobDocumentsTable)
        .innerJoin(jobsTable, eq(jobsTable.id, jobDocumentsTable.jobId))
        .where(and(...uploadedConds))
        .limit(1);
      if (uploaded.length > 0) continue;

      // Respect intentional lead deletions: an admin who deleted the lead
      // does not want the customer chased for paperwork.
      const tombstoned = await hasLeadDeletionTombstone(cand.companyId, {
        rccNumber: cand.estimateNumber,
        clientId: cand.clientId,
        email,
        phone: cand.clientPhone,
      });
      if (tombstoned) continue;

      const uploadUrl = `${baseUrl}/plat-upload/${cand.token}`;
      const identity = await getCompanyIdentity(cand.companyId);
      await sendOutlookEmail({
        to: email,
        subject: "Friendly reminder: please upload your plat of survey",
        html: reminderEmailHtml({
          firstName: cand.clientFirstName ?? "",
          uploadUrl,
          companyName: identity.name,
          companyPhone: identity.phone,
        }),
        companyId: cand.companyId,
      });

      // Stamp only after a successful send so a transient email failure is
      // retried on the next run; once stamped, this token never reminds again.
      await db
        .update(signingTokensTable)
        .set({ reminderSentAt: new Date() })
        .where(eq(signingTokensTable.id, cand.id));
      sent++;
    } catch (err) {
      failed++;
      console.error(
        `[PlatUploadReminder] Failed to process plat-upload token ${cand.id}:`,
        err,
      );
    }
  }

  return { sent, failed, considered: candidates.length };
}
