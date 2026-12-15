import { sendOutlookEmail } from "./outlookClient";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Sends a "thanks for your business — leave us a Google review" email to a
 * customer whose invoice was just marked paid.
 *
 * The company name and review link are per-company settings (companies
 * table); callers must skip the send entirely when the company has no
 * review link configured.
 *
 * Best-effort: callers must not let a mail failure break the status update
 * itself. Returns true when the message was sent.
 */
export async function sendGoogleReviewEmail(params: {
  to: string;
  firstName?: string | null;
  companyName: string;
  reviewLink: string;
  companyPhone?: string | null;
}): Promise<boolean> {
  const to = (params.to || "").trim();
  if (!to) return false;

  const companyName = (params.companyName || "").trim();
  const reviewLink = (params.reviewLink || "").trim();
  if (!companyName || !reviewLink) return false;

  const rawName = (params.firstName || "").trim();
  const phone = (params.companyPhone || "").trim();

  const subject = `Thank you from ${companyName} — we'd love your feedback`;

  const safeLink = escapeHtml(reviewLink);
  const htmlBody = `
    <div style="font-family: Arial, Helvetica, sans-serif; color: #1a1a1a; line-height: 1.6; max-width: 560px; margin: 0 auto;">
      <p>Hi${rawName ? ` ${escapeHtml(rawName)}` : ""},</p>
      <p>Thank you for your payment and for choosing <strong>${escapeHtml(companyName)}</strong> — it was a pleasure working with you.</p>
      <p>If you were happy with our work, would you take a minute to leave us a Google review? It really helps our small business grow.</p>
      <p style="margin: 24px 0;">
        <a href="${safeLink}" style="background: #5C1A0B; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">Leave a Google Review</a>
      </p>
      <p style="font-size: 13px; color: #555;">Or copy this link: <a href="${safeLink}" style="color: #5C1A0B;">${safeLink}</a></p>
      <p style="margin-top: 24px;">Thanks again — we hope to work with you on your next project.<br/><strong>${escapeHtml(companyName)}</strong></p>${
        phone
          ? `
      <p style="font-size: 13px; color: #6b7280; margin: 8px 0 0;">${escapeHtml(phone)}</p>`
          : ""
      }
    </div>
  `.trim();

  await sendOutlookEmail({
    to,
    subject,
    html: htmlBody,
  });
  return true;
}
