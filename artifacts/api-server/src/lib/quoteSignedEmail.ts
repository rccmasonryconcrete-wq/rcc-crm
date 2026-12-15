import { sendOutlookEmail } from "./outlookClient";
import { getCompanyIdentity } from "./companyIdentity";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Sends the customer the combined "thanks for signing + 25% deposit request"
 * email. Fired from the RTP checklist PATCH when the office enters the
 * deposit payment link (NOT at signing time — the office holds the thank-you
 * until the deposit link exists so one email carries both).
 *
 * Self-isolating: a missing recipient or a send failure is logged and
 * swallowed so it can never break the checklist save. Returns `true` only
 * when the email was actually handed to Outlook, so the caller can decide
 * whether to stamp the job's `deposit_email_sent_at` marker — a failed send
 * must stay re-sendable.
 *
 * When a rendered copy of the signed quote is supplied it is attached to the
 * email so the customer keeps a record of exactly what they signed.
 */
export async function sendQuoteSignedDepositRequest(opts: {
  companyId: number | null | undefined;
  toEmail: string | null | undefined;
  clientName: string | null | undefined;
  depositLink: string;
  quotePdf?: { buffer: Buffer; fileName: string } | null;
  // Public token-gated URL where the customer can upload their plat of
  // survey. Only supplied when the signed quote is flagged permitNeeded —
  // when absent, the email renders without the upload section.
  platUploadUrl?: string | null;
}): Promise<boolean> {
  const to = (opts.toEmail ?? "").trim();
  if (!to) {
    console.warn(
      "[QuoteSignedEmail] No recipient email on file; skipping signed-quote deposit request.",
    );
    return false;
  }

  // White-label: the thank-you speaks as the company that owns the quote.
  const identity = await getCompanyIdentity(opts.companyId ?? null);
  const safeCompany = escapeHtml(identity.name);

  const name = (opts.clientName ?? "").trim() || "there";
  const safeName = escapeHtml(name);
  const link = opts.depositLink.trim();
  const safeLink = escapeHtml(link);
  const subject =
    "Thank you for signing — your 25% deposit is needed to schedule your project";

  const hasQuoteCopy = !!opts.quotePdf;
  const quoteCopyLine = hasQuoteCopy
    ? `<p>A copy of your signed quote is attached to this email for your records.</p>`
    : "";

  // Permit jobs need the customer's plat of survey before the village will
  // issue the permit. When the quote is permit-flagged, add a prominent
  // upload button linking to the public token-gated upload page.
  const platUploadUrl = (opts.platUploadUrl ?? "").trim();
  const platSection = platUploadUrl
    ? `
      <div style="background:#fdf6f3; border:1px solid #e8d5cd; border-radius:8px; padding:16px 20px; margin:20px 0;">
        <p style="margin:0 0 8px;"><strong>Your project requires a permit.</strong></p>
        <p style="margin:0 0 16px;">To keep things moving, please upload a copy of your plat of survey — a photo or PDF works. You should have received it when you purchased your home.</p>
        <div style="text-align:center;">
          <a href="${platUploadUrl}" style="display:inline-block;background:#5C1A0B;color:#ffffff;text-decoration:none;padding:14px 32px;border-radius:8px;font-size:15px;font-weight:600;">Upload your plat of survey</a>
        </div>
        <p style="margin:16px 0 0; font-size:13px; color:#6b7280;">Or copy this link into your browser:<br/><span style="word-break:break-all; color:#5C1A0B;">${platUploadUrl}</span></p>
      </div>`
    : "";

  const html = `
    <div style="font-family: Arial, Helvetica, sans-serif; color:#1f2937; line-height:1.6; max-width:560px; margin:0 auto;">
      <p>Hi ${safeName},</p>
      <p>Thank you for signing your quote with ${safeCompany}. We're glad to have the opportunity to work with you.</p>
      ${quoteCopyLine}
      <p>To get your project on our schedule, we need your <strong>25% deposit</strong>. Once your deposit is received, we'll confirm your scheduled start date.</p>
      <p>You can make your deposit payment here:</p>
      <p><a href="${safeLink}" style="color:#2563eb; word-break:break-all;">${safeLink}</a></p>
      ${platSection}
      <p>If you have any questions in the meantime, simply reply to this email and we'll be happy to help.</p>
      <p>Thank you again for choosing ${safeCompany}.</p>
      <p>Warm regards,<br/><strong>The ${safeCompany} Team</strong></p>${
        identity.phone
          ? `
      <p style="font-size:13px; color:#6b7280; margin:8px 0 0;">${escapeHtml(identity.phone)}</p>`
          : ""
      }
    </div>
  `.trim();

  try {
    await sendOutlookEmail({
      to,
      subject,
      html,
      companyId: opts.companyId ?? null,
      attachments: opts.quotePdf
        ? [
            {
              name: opts.quotePdf.fileName,
              contentBytes: opts.quotePdf.buffer.toString("base64"),
              contentType: "application/pdf",
            },
          ]
        : undefined,
    });
    return true;
  } catch (err) {
    console.error(
      "[QuoteSignedEmail] Failed to send signed-quote deposit request:",
      err,
    );
    return false;
  }
}
