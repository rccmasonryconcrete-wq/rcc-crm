import { getCompanyIdentity } from "./companyIdentity";
import { DEFAULT_BRAND_COLOR, getCompanyProfile, readableOn } from "./companyProfile";
import { sendOutlookEmail } from "./outlookClient";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function paragraphs(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 16px;">${escapeHtml(p.trim()).replace(/\n/g, "<br/>")}</p>`)
    .join("");
}

/**
 * The one look for emails that go out under a contractor's name: their logo,
 * color, signature and contact lines. `text` is plain text and always escaped.
 */
export async function renderBrandedEmail(opts: {
  companyId: number;
  text: string;
  button?: { label: string; url: string };
  baseUrl: string;
}): Promise<{ html: string; companyName: string }> {
  const [identity, profile] = await Promise.all([
    getCompanyIdentity(opts.companyId),
    getCompanyProfile(opts.companyId),
  ]);
  const color = profile.brandColor ?? DEFAULT_BRAND_COLOR;
  const onColor = readableOn(color);
  const name = escapeHtml(identity.name);
  const header = identity.logoUrl
    ? `<img src="${escapeHtml(`${opts.baseUrl}/api/branding/logo?company=${opts.companyId}`)}" alt="${name}" height="56" style="height:56px;max-width:240px;" />`
    : `<span style="font-size:20px;font-weight:bold;">${name}</span>`;
  const button = opts.button
    ? `<p style="margin:24px 0;"><a href="${escapeHtml(opts.button.url)}" style="background:${color};color:${onColor};padding:13px 22px;border-radius:6px;text-decoration:none;font-weight:bold;display:inline-block;">${escapeHtml(opts.button.label)}</a></p>`
    : "";
  const signature = profile.emailSignature?.trim() ? paragraphs(profile.emailSignature) : `<p style="margin:0 0 16px;">${name}</p>`;
  const contact = [identity.phone, identity.email, identity.website, profile.licenseNumber ? `License ${profile.licenseNumber}` : null]
    .filter((v): v is string => !!v)
    .map(escapeHtml)
    .join(" &middot; ");
  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;color:#1a1a1a;line-height:1.55;font-size:16px;max-width:560px;margin:0 auto;">
      <div style="border-bottom:3px solid ${color};padding:16px 0;margin-bottom:24px;">${header}</div>
      ${paragraphs(opts.text)}
      ${button}
      ${signature}
      <p style="font-size:13px;color:#5f5f5f;border-top:1px solid #dddddd;padding-top:12px;margin-top:24px;">${contact}</p>
    </div>`.trim();
  return { html, companyName: identity.name };
}

export async function sendBrandedEmail(opts: {
  companyId: number;
  to: string;
  subject: string;
  text: string;
  button?: { label: string; url: string };
  baseUrl: string;
}): Promise<void> {
  const { html } = await renderBrandedEmail(opts);
  await sendOutlookEmail({ to: opts.to, subject: opts.subject, html, companyId: opts.companyId });
}

/** Address used in emails sent by background jobs, where there is no request. */
export function appBaseUrl(): string {
  return (process.env.PUBLIC_APP_ORIGIN || process.env.PUBLIC_APP_URL || "http://localhost").trim().replace(/\/+$/, "");
}
