import { db, workersTable, companiesTable } from "@workspace/db";
import { and, eq, inArray } from "drizzle-orm";
import { getCompanyEmailIdentity } from "./companyEmail";

// Workers shown in the digest. Only "active" workers whose classification
// drives a required tax form (w2 → W-4, 1099 → W-9) and who have no
// `taxFormDriveFileId` recorded.
export interface MissingTaxFormWorker {
  id: number;
  name: string;
  classification: string;
  requiredForm: "W-4" | "W-9";
  // "none" — no form ever uploaded for this worker.
  // "wrong_kind" — a form exists but doesn't match the worker's
  // current classification (e.g. they were reclassified from W2 → 1099
  // and the old W-4 is still attached). The payroll/workers UI flags
  // both cases as missing, so this digest mirrors that rule.
  reason: "none" | "wrong_kind";
}

export interface CompanyDigest {
  companyId: number;
  companyName: string;
  adminEmail: string | null;
  workers: MissingTaxFormWorker[];
}

// Reads the public app URL from env. The scheduler has no `req` to derive
// the host from, so this is the only way to build emailed links.
//
// Order matters: REPLIT_DOMAINS must win over REPLIT_DEV_DOMAIN. The
// production deployment machine sets BOTH — and its REPLIT_DEV_DOMAIN is an
// internal *.picard.replit.dev address that serves nothing publicly. When
// this helper preferred REPLIT_DEV_DOMAIN, every scheduler-sent email
// (plat-of-survey reminders, tax-form digests) carried dead links in
// production. In the dev workspace REPLIT_DOMAINS holds the dev domain
// anyway, so this order works in both environments. PUBLIC_APP_URL, when
// set (production: https://rcccrm.com), overrides everything.
export function getPublicAppBaseUrl(): string {
  const explicit = process.env["PUBLIC_APP_URL"];
  if (explicit) return explicit.replace(/\/$/, "");
  const replitDomains = process.env["REPLIT_DOMAINS"];
  if (replitDomains) {
    const first = replitDomains.split(",")[0]?.trim();
    if (first) return `https://${first}`;
  }
  const replitDomain = process.env["REPLIT_DEV_DOMAIN"];
  if (replitDomain) return `https://${replitDomain}`;
  return "";
}

function requiredFormFor(classification: string): "W-4" | "W-9" | null {
  if (classification === "w2") return "W-4";
  if (classification === "1099") return "W-9";
  return null;
}

function expectedKindFor(classification: string): "w4" | "w9" | null {
  if (classification === "w2") return "w4";
  if (classification === "1099") return "w9";
  return null;
}

// Mirrors the "missing tax form" rule used by the payroll & workers UI
// (artifacts/masonry-crm/src/pages/payroll-tab.tsx `isMissingTaxForm`
// and artifacts/masonry-crm/src/pages/workers.tsx). A worker is missing
// when either (a) no form has been uploaded, or (b) the uploaded form's
// kind doesn't match their current classification — the latter catches
// W2↔1099 reclassifications where an old form is still attached.
export function classifyMissing(worker: {
  classification: string;
  taxFormKind: string | null;
  taxFormUploadedAt: Date | string | null;
}): "none" | "wrong_kind" | null {
  const expected = expectedKindFor(worker.classification);
  if (!expected) return null;
  if (!worker.taxFormUploadedAt || !worker.taxFormKind) return "none";
  if (worker.taxFormKind !== expected) return "wrong_kind";
  return null;
}

// Returns one digest per company that has at least one active worker
// missing their required tax form. Companies with nothing to report are
// omitted so we don't spam admins with empty emails.
export async function collectMissingTaxFormDigests(): Promise<CompanyDigest[]> {
  // We can't fully filter "missing" in SQL because the rule includes a
  // classification ↔ taxFormKind mismatch (W2 worker with a W-9 on file
  // still counts as missing). So we narrow to active w2/1099 workers in
  // SQL and apply `classifyMissing` in code to stay in lock-step with
  // the payroll/workers UI rule.
  const rows = await db
    .select({
      id: workersTable.id,
      name: workersTable.name,
      classification: workersTable.classification,
      companyId: workersTable.companyId,
      taxFormKind: workersTable.taxFormKind,
      taxFormUploadedAt: workersTable.taxFormUploadedAt,
    })
    .from(workersTable)
    .where(
      and(
        eq(workersTable.status, "active"),
        inArray(workersTable.classification, ["w2", "1099"]),
      ),
    );

  if (rows.length === 0) return [];

  const byCompany = new Map<number, MissingTaxFormWorker[]>();
  for (const r of rows) {
    if (r.companyId == null) continue;
    const required = requiredFormFor(r.classification);
    if (!required) continue;
    const reason = classifyMissing(r);
    if (!reason) continue;
    const list = byCompany.get(r.companyId) ?? [];
    list.push({
      id: r.id,
      name: r.name,
      classification: r.classification,
      requiredForm: required,
      reason,
    });
    byCompany.set(r.companyId, list);
  }

  if (byCompany.size === 0) return [];

  const companyIds = Array.from(byCompany.keys());
  const companyRows = await db
    .select({ id: companiesTable.id, name: companiesTable.name })
    .from(companiesTable)
    .where(inArray(companiesTable.id, companyIds));
  const nameById = new Map(companyRows.map((c) => [c.id, c.name]));

  const digests: CompanyDigest[] = [];
  for (const [companyId, workers] of byCompany.entries()) {
    workers.sort((a, b) => a.name.localeCompare(b.name));
    const identity = await getCompanyEmailIdentity(companyId);
    // Only route to the company's own admin email. We intentionally do
    // NOT fall back to a global `ADMIN_EMAIL` env var here: in a multi-
    // company deployment, that would mail one tenant's worker
    // compliance data to another tenant's mailbox. If no per-company
    // address is on file, the sender below skips the company instead.
    digests.push({
      companyId,
      companyName: nameById.get(companyId) ?? `Company #${companyId}`,
      adminEmail: identity.email ?? null,
      workers,
    });
  }
  return digests;
}

export function renderDigestEmail(digest: CompanyDigest, workersUrl: string): {
  subject: string;
  html: string;
  text: string;
} {
  const count = digest.workers.length;
  const subject = `${count} worker${count === 1 ? "" : "s"} missing tax forms — ${digest.companyName}`;

  const escape = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const reasonLabel = (r: "none" | "wrong_kind") =>
    r === "wrong_kind" ? "wrong form on file" : "no form uploaded";
  const rows = digest.workers
    .map(
      (w) =>
        `<tr><td style="padding:8px 12px;border-bottom:1px solid #eee">${escape(w.name)}</td>` +
        `<td style="padding:8px 12px;border-bottom:1px solid #eee;color:#555">${w.classification.toUpperCase()}</td>` +
        `<td style="padding:8px 12px;border-bottom:1px solid #eee;color:#a33;font-weight:600">${w.requiredForm}</td>` +
        `<td style="padding:8px 12px;border-bottom:1px solid #eee;color:#777;font-size:13px">${reasonLabel(w.reason)}</td></tr>`,
    )
    .join("");

  const linkBlock = workersUrl
    ? `<p style="margin:24px 0"><a href="${escape(workersUrl)}" style="display:inline-block;background:#5C1A0B;color:#fff;text-decoration:none;padding:10px 20px;border-radius:6px;font-weight:600">Open Workers page</a></p>`
    : `<p style="margin:24px 0;color:#555">Open the Workers page in the CRM to upload the missing forms.</p>`;

  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 0"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.1)">
<tr><td style="background:#5C1A0B;padding:20px 28px;color:#fff">
  <h1 style="margin:0;font-size:20px">Weekly tax form digest</h1>
  <p style="margin:4px 0 0;opacity:.85;font-size:14px">${escape(digest.companyName)}</p>
</td></tr>
<tr><td style="padding:24px 28px;color:#333">
  <p style="margin:0 0 12px">The following active ${count === 1 ? "worker is" : "workers are"} missing required tax forms:</p>
  <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px">
    <thead><tr style="background:#fafafa">
      <th align="left" style="padding:8px 12px;border-bottom:1px solid #ddd">Worker</th>
      <th align="left" style="padding:8px 12px;border-bottom:1px solid #ddd">Type</th>
      <th align="left" style="padding:8px 12px;border-bottom:1px solid #ddd">Missing</th>
      <th align="left" style="padding:8px 12px;border-bottom:1px solid #ddd">Reason</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>
  ${linkBlock}
  <p style="margin:8px 0 0;color:#888;font-size:12px">You're receiving this because you're listed as the admin contact for ${escape(digest.companyName)}. This digest is only sent when at least one worker is missing a form.</p>
</td></tr></table>
</td></tr></table></body></html>`;

  const textLines = [
    `Weekly tax form digest — ${digest.companyName}`,
    ``,
    `The following active worker${count === 1 ? " is" : "s are"} missing required tax forms:`,
    ...digest.workers.map(
      (w) =>
        `  • ${w.name} (${w.classification.toUpperCase()}) — missing ${w.requiredForm} (${reasonLabel(w.reason)})`,
    ),
    ``,
    workersUrl ? `Open the Workers page: ${workersUrl}` : `Open the Workers page in the CRM to upload the missing forms.`,
  ];

  return { subject, html, text: textLines.join("\n") };
}

// Public for the scheduler. Sends one email per company with missing
// forms. Returns counters for logging. Errors are isolated per-company so
// one failure can't take down the rest of the batch.
export async function sendWeeklyTaxFormDigest(): Promise<{
  considered: number;
  sent: number;
  skippedNoAdmin: number;
  failed: number;
}> {
  const digests = await collectMissingTaxFormDigests();
  if (digests.length === 0) {
    return { considered: 0, sent: 0, skippedNoAdmin: 0, failed: 0 };
  }

  const { sendOutlookEmail } = await import("./outlookClient");

  const baseUrl = getPublicAppBaseUrl();
  const workersUrl = baseUrl ? `${baseUrl}/workers` : "";

  let sent = 0;
  let skippedNoAdmin = 0;
  let failed = 0;
  for (const digest of digests) {
    if (!digest.adminEmail) {
      console.warn(
        `[TaxFormDigest] Skipping company ${digest.companyId} (${digest.companyName}): no admin email on file.`,
      );
      skippedNoAdmin++;
      continue;
    }
    try {
      const { subject, html } = renderDigestEmail(digest, workersUrl);

      // sendOutlookEmail resolves the company's configured contact email
      // into Reply-To and its display name automatically via companyId.
      await sendOutlookEmail({
        to: digest.adminEmail,
        subject,
        html,
        companyId: digest.companyId,
      });
      sent++;
    } catch (err) {
      console.error(
        `[TaxFormDigest] Failed to send digest for company ${digest.companyId} (${digest.companyName}):`,
        err,
      );
      failed++;
    }
  }
  return { considered: digests.length, sent, skippedNoAdmin, failed };
}
