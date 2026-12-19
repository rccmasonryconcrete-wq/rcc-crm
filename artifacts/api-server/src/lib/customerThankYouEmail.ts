import { sendOutlookEmail } from "./outlookClient";
import { getCompanyIdentity } from "./companyIdentity";
import { getCompanyProfile, thankYouText } from "./companyProfile";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Sends a "thanks for filling out the form" confirmation to a customer who
 * just submitted an intake / request-info form. Branded with the identity
 * of the company that owns the request token.
 *
 * This is best-effort: callers should not let a mail failure break the form
 * submission itself. It returns true when the message was sent.
 */
export async function sendCustomerThankYouEmail(params: {
  to: string;
  firstName?: string;
  companyId?: number | null;
}): Promise<boolean> {
  const to = (params.to || "").trim();
  if (!to) return false;

  const identity = await getCompanyIdentity(params.companyId ?? null);
  const safeCompany = escapeHtml(identity.name);
  const profile = params.companyId ? await getCompanyProfile(params.companyId) : null;
  const opening = escapeHtml(thankYouText(identity.name, profile?.thankYouMessage ?? null, true)).replace(/\n/g, "<br/>");
  const phone = (identity.phone ?? "").trim();

  const rawName = (params.firstName || "").trim();
  const greetingName = rawName ? `, ${rawName}` : "";

  const subject = `Thanks for reaching out to ${identity.name}`;

  // Only render the "call us" fallback when this company has a phone on
  // file — never another company's number.
  const phoneLine = phone
    ? `<p>If you don't hear from us within 24 hours, please call us at <a href="tel:${phone.replace(/[^0-9]/g, "")}" style="color: #5C1A0B; font-weight: bold; text-decoration: none;">${escapeHtml(phone)}</a> and we'll make sure you're taken care of.</p>`
    : `<p>If you don't hear from us within 24 hours, simply reply to this email and we'll make sure you're taken care of.</p>`;

  const htmlBody = `
    <div style="font-family: Arial, Helvetica, sans-serif; color: #1a1a1a; line-height: 1.6; max-width: 560px; margin: 0 auto;">
      <p>Hi${escapeHtml(greetingName)},</p>
      <p>${opening}</p>
      <p>A member of our team will contact you <strong>within the next 24 hours</strong> to schedule a site visit and get your quote issued.</p>
      ${phoneLine}
      <p style="margin-top: 24px;">Talk soon,<br/><strong>${safeCompany}</strong></p>
    </div>
  `.trim();

  await sendOutlookEmail({
    to,
    subject,
    html: htmlBody,
    companyId: params.companyId ?? null,
  });
  return true;
}
