import { Router, type IRouter } from "express";
import { db, jobsTable, clientsTable, estimatesTable, invoicesTable, scheduleTable, leadsTable, jobDocumentsTable, jobDepositsTable, companiesTable, workersTable, type Job } from "@workspace/db";
import { resolveWorkerPayout } from "@workspace/payout";
import { getCompanySubPayoutPercent } from "../lib/payout";
import { eq, sql, and, desc, isNull, isNotNull, getTableColumns } from "drizzle-orm";
import { CreateJobBody, UpdateJobBody } from "@workspace/api-zod";
import { validateClientOwnership } from "../lib/tenantGuard";
import { validateBody } from "../lib/validateBody";
import { getLeadAssignmentsMap } from "./leads";
import { sendOutlookEmail } from "../lib/outlookClient";
import { getCompanyEmailIdentity } from "../lib/companyEmail";
import { isRccCompanyName } from "../lib/companyIdentity";
import { readFileSync } from "fs";
import { join } from "path";

const router: IRouter = Router();

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function jobCompletionEmail(opts: {
  firstName: string;
  jobTitle: string;
  contactEmail: string;
  contactPhone: string | null;
  companyName: string;
  reviewLink: string | null;
}) {
  const escapedCompanyName = opts.companyName
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  // Only pitch a Google review when this company has a review link
  // configured — otherwise the ask (and button) are omitted entirely.
  const reviewSection = opts.reviewLink
    ? `<p style="margin:0 0 24px;color:#555;font-size:15px">If you had a great experience, we'd really appreciate a quick Google review — it helps other homeowners find quality masonry work and means the world to our team.</p>
          <div style="text-align:center;margin:32px 0">
            <a href="${opts.reviewLink}" style="display:inline-block;background:#5C1A0B;color:#fff;text-decoration:none;padding:16px 40px;border-radius:8px;font-size:16px;font-weight:600;letter-spacing:.3px">Leave a Google Review ⭐</a>
          </div>`
    : "";
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 0">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.1)">
        <tr><td style="background:#5C1A0B;padding:24px 32px">
          <h1 style="margin:0;color:#fff;font-size:22px;font-weight:700">${escapedCompanyName}</h1>
          <p style="margin:4px 0 0;color:rgba(255,255,255,.85);font-size:14px">Job Complete</p>
        </td></tr>
        <tr><td style="padding:32px">
          <p style="margin:0 0 8px;color:#555;font-size:15px">Hi ${opts.firstName},</p>
          <p style="margin:0 0 16px;color:#555;font-size:15px">Great news — your project <strong>${opts.jobTitle}</strong> is complete! We hope you're thrilled with the results.</p>
          <p style="margin:0 0 16px;color:#555;font-size:15px">We've attached two care guides to help you maintain your masonry and concrete work for years to come. A little upkeep goes a long way in protecting your investment!</p>
          ${reviewSection}
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f9f9;border-radius:8px;padding:20px;border:1px solid #eee;margin:24px 0">
            <tr><td>
              <p style="margin:0 0 8px;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:.5px">Attached Guides</p>
              <p style="margin:0 0 4px;font-size:14px;color:#1a1a1a">📄 Masonry Care &amp; Maintenance Guide</p>
              <p style="margin:0;font-size:14px;color:#1a1a1a">📄 Concrete Care &amp; Maintenance Guide</p>
            </td></tr>
          </table>
          <p style="margin:16px 0 0;color:#555;font-size:15px">Thank you for choosing ${escapedCompanyName} — it was a pleasure working with you!</p>
          <p style="margin:24px 0 0;color:#1a1a1a;font-size:15px;font-weight:600">— The ${escapedCompanyName} Team</p>${
            opts.contactEmail
              ? `
          <p style="margin:8px 0 0;color:#888;font-size:13px">${opts.contactEmail}</p>`
              : ""
          }${
            opts.contactPhone
              ? `
          <p style="margin:4px 0 0;color:#888;font-size:13px">${escapeHtml(opts.contactPhone)}</p>`
              : ""
          }
        </td></tr>
        <tr><td style="padding:20px 32px;background:#f9f9f9;border-top:1px solid #eee">
          <p style="margin:0;color:#999;font-size:12px;text-align:center">${escapedCompanyName} · This is an automated message.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

let cachedGuideBytes: { masonry: string; concrete: string } | null = null;
// White-label: the guide *contents* are shared, but the attachment display
// names are only RCC-branded for RCC itself — every other company attaches
// them under generic names.
function getCareGuideAttachments(isRcc: boolean) {
  if (!cachedGuideBytes) {
    const assetsDir = join(__dirname, "../../assets");
    cachedGuideBytes = {
      masonry: readFileSync(join(assetsDir, "RCC_Masonry_Care_Guide.docx")).toString("base64"),
      concrete: readFileSync(join(assetsDir, "RCC_Concrete_Care_Guide.docx")).toString("base64"),
    };
  }
  const prefix = isRcc ? "RCC " : "";
  return [
    {
      name: `${prefix}Masonry Care & Maintenance Guide.docx`,
      contentBytes: cachedGuideBytes.masonry,
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    },
    {
      name: `${prefix}Concrete Care & Maintenance Guide.docx`,
      contentBytes: cachedGuideBytes.concrete,
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    },
  ];
}

async function sendJobCompletionEmail(jobId: number) {
  try {
    const [job] = await db
      .select({ id: jobsTable.id, title: jobsTable.title, clientId: jobsTable.clientId })
      .from(jobsTable)
      .where(eq(jobsTable.id, jobId));
    if (!job || !job.clientId) return;

    const [client] = await db
      .select()
      .from(clientsTable)
      .where(eq(clientsTable.id, job.clientId));
    if (!client || !client.email || !client.email.trim()) {
      console.log(`[JobComplete] No email for client ${job.clientId}, skipping completion email`);
      return;
    }

    const [jobRow] = await db.select({ companyId: jobsTable.companyId }).from(jobsTable).where(eq(jobsTable.id, jobId));
    const companyId = jobRow?.companyId ?? null;
    const identity = await getCompanyEmailIdentity(companyId);
    const contactEmail = identity.email || "";

    // Per-company branding: name + optional Google review link. Never fall
    // back to another company's details — if the company row is missing we
    // use a neutral name and skip the review ask entirely.
    let companyName = identity.displayName || "Our Team";
    let reviewLink: string | null = null;
    let contactPhone: string | null = null;
    if (companyId) {
      const [company] = await db
        .select({ name: companiesTable.name, googleReviewLink: companiesTable.googleReviewLink, phone: companiesTable.phone })
        .from(companiesTable)
        .where(eq(companiesTable.id, companyId));
      if (company) {
        companyName = company.name;
        reviewLink = (company.googleReviewLink || "").trim() || null;
        contactPhone = (company.phone || "").trim() || null;
      }
    }

    await sendOutlookEmail({
      to: client.email,
      subject: `Your Project is Complete! — ${companyName}`,
      html: jobCompletionEmail({ firstName: client.firstName, jobTitle: job.title, contactEmail, contactPhone, companyName, reviewLink }),
      attachments: getCareGuideAttachments(isRccCompanyName(companyName)),
      companyId,
    });
    console.log(`[JobComplete] Sent completion email to ${client.email} for job #${jobId}`);
  } catch (err) {
    console.error(`[JobComplete] Failed to send completion email for job #${jobId}:`, err);
  }
}

router.get("/jobs", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const { status, clientId, includeArchived } = req.query as {
      status?: string;
      clientId?: string;
      includeArchived?: string;
    };

    // Optional filters: only apply when present and well-formed. We do not
    // 400 on a malformed clientId here — historically this endpoint silently
    // ignored these query params, so callers may be passing junk. Falling
    // back to "no filter" preserves that tolerance while still honoring
    // valid input.
    const filters = [eq(jobsTable.companyId, companyId)];
    // Hide jobs whose invoice has been marked Paid (soft-archived). They live
    // only in the Invoices "Archived" folder now, never in active job lists.
    // The Completed Jobs page opts back in with `?includeArchived=true` so
    // finished work stays browsable after its invoice is paid; every
    // existing caller omits the flag and keeps the archived jobs hidden.
    if (includeArchived !== "true" && includeArchived !== "1") {
      filters.push(isNull(jobsTable.archivedAt));
    }
    if (typeof status === "string" && status.length > 0) {
      filters.push(eq(jobsTable.status, status));
    } else {
      // Hide completed jobs from the Scheduled Leads page by default —
      // completion now hands the folder over to Invoicing, so the job
      // card would otherwise linger forever. Explicit `?status=completed`
      // still works for callers that want the full history.
      filters.push(sql`${jobsTable.status} <> 'completed'`);
    }
    if (typeof clientId === "string" && /^\d+$/.test(clientId)) {
      // Strict integer string only — `Number.parseInt("8abc")` would
      // otherwise yield 8 and silently filter on a value the caller did
      // not actually mean.
      const parsedClientId = Number.parseInt(clientId, 10);
      if (Number.isSafeInteger(parsedClientId)) {
        filters.push(eq(jobsTable.clientId, parsedClientId));
      }
    }

    // Pre-pick at most one lead row per client (the most recently updated)
    // using DISTINCT ON, so the join below can never fan out a job into
    // multiple rows because the client has multiple leads. We keep this as
    // a leftJoin (no stage filter) for the same reason as before: jobs are
    // the source of truth for active work and must remain visible even if
    // the lead's stage drifts or no matching lead exists at all.
    const latestLeadPerClient = db
      .selectDistinctOn([leadsTable.convertedToClientId], {
        convertedToClientId: leadsTable.convertedToClientId,
        id: leadsTable.id,
        address: leadsTable.address,
        phone: leadsTable.phone,
        email: leadsTable.email,
        notes: leadsTable.notes,
        rccNumber: leadsTable.rccNumber,
        source: leadsTable.source,
        projectType: leadsTable.projectType,
        estimatedValue: leadsTable.estimatedValue,
        projectedStartDate: leadsTable.projectedStartDate,
        company: leadsTable.company,
        assignedWorkerId: leadsTable.assignedWorkerId,
      })
      .from(leadsTable)
      .where(and(eq(leadsTable.companyId, companyId), isNotNull(leadsTable.convertedToClientId)))
      .orderBy(leadsTable.convertedToClientId, desc(leadsTable.updatedAt), desc(leadsTable.id))
      .as("latest_lead");

    // Same trick for estimates: pick the most recently updated estimate
    // per client, so a client with multiple estimates does not fan its job
    // out into one row per estimate.
    const latestEstimatePerClient = db
      .selectDistinctOn([estimatesTable.clientId], {
        clientId: estimatesTable.clientId,
        id: estimatesTable.id,
        notes: estimatesTable.notes,
      })
      .from(estimatesTable)
      .where(eq(estimatesTable.companyId, companyId))
      .orderBy(estimatesTable.clientId, desc(estimatesTable.updatedAt), desc(estimatesTable.id))
      .as("latest_estimate");

    const jobs = await db
      .select({
        id: jobsTable.id,
        title: jobsTable.title,
        clientId: jobsTable.clientId,
        jobType: jobsTable.jobType,
        status: jobsTable.status,
        description: jobsTable.description,
        address: jobsTable.address,
        city: jobsTable.city,
        state: jobsTable.state,
        startDate: jobsTable.startDate,
        endDate: jobsTable.endDate,
        squareFootage: jobsTable.squareFootage,
        concreteDepth: jobsTable.concreteDepth,
        concreteMix: jobsTable.concreteMix,
        estimatedYards: jobsTable.estimatedYards,
        totalValue: jobsTable.totalValue,
        phase: jobsTable.phase,
        permitCompletedAt: jobsTable.permitCompletedAt,
        depositLink: jobsTable.depositLink,
        permitAppSubmitted: jobsTable.permitAppSubmitted,
        permitApprovedOverride: jobsTable.permitApprovedOverride,
        depositPaidOverride: jobsTable.depositPaidOverride,
        archivedAt: jobsTable.archivedAt,
        subPaySheetSharedAt: jobsTable.subPaySheetSharedAt,
        clientScheduleNotifiedAt: jobsTable.clientScheduleNotifiedAt,
        depositEmailSentAt: jobsTable.depositEmailSentAt,
        arrivalTime: jobsTable.arrivalTime,
        arrivalNotifiedAt: jobsTable.arrivalNotifiedAt,
        // Total recorded client payments for this job (Payment Tracker rows).
        // The In Progress checklist derives "50% deposit paid" from this sum
        // vs. half the job's total value. Correlated scalar subquery (same
        // pattern as permitDocDriveFileId) so the join can't fan out rows.
        depositsTotal: sql<string>`(
          SELECT COALESCE(SUM(${jobDepositsTable.amount}), 0)
          FROM ${jobDepositsTable}
          WHERE ${jobDepositsTable.jobId} = ${jobsTable.id}
            AND ${jobDepositsTable.companyId} = ${companyId}
        )`.as("deposits_total"),
        createdAt: jobsTable.createdAt,
        updatedAt: jobsTable.updatedAt,
        clientName: sql<string>`${clientsTable.firstName} || ' ' || ${clientsTable.lastName}`.as("client_name"),
        leadAddress: latestLeadPerClient.address,
        leadPhone: latestLeadPerClient.phone,
        leadEmail: latestLeadPerClient.email,
        leadNotes: latestLeadPerClient.notes,
        leadRccNumber: latestLeadPerClient.rccNumber,
        leadSource: latestLeadPerClient.source,
        leadProjectType: latestLeadPerClient.projectType,
        leadEstimatedValue: latestLeadPerClient.estimatedValue,
        leadProjectedStartDate: latestLeadPerClient.projectedStartDate,
        leadCompany: latestLeadPerClient.company,
        leadId: latestLeadPerClient.id,
        leadAssignedWorkerId: latestLeadPerClient.assignedWorkerId,
        estimateId: latestEstimatePerClient.id,
        // Match the same linkage permits.ts uses: the estimate whose
        // estimate_number == the lead's rcc_number for this client.
        // Using "latest estimate per client" instead can attach permit
        // status from an unrelated quote when a client has multiple.
        permitNeeded: sql<boolean>`EXISTS (
          SELECT 1 FROM ${estimatesTable}
          WHERE ${estimatesTable.companyId} = ${companyId}
            AND ${estimatesTable.estimateNumber} = ${latestLeadPerClient.rccNumber}
            AND ${estimatesTable.clientId} = ${jobsTable.clientId}
            AND ${estimatesTable.notes} LIKE '%"permitNeeded":true%'
        )`.as("permit_needed"),
        // Most recently uploaded permit-category document for this job (if any).
        // Used by the Scheduled Leads card to render a "View Permit" link.
        permitDocDriveFileId: sql<string | null>`(
          SELECT ${jobDocumentsTable.driveFileId}
          FROM ${jobDocumentsTable}
          WHERE ${jobDocumentsTable.jobId} = ${jobsTable.id}
            AND ${jobDocumentsTable.companyId} = ${companyId}
            AND ${jobDocumentsTable.category} = 'permit'
            AND ${jobDocumentsTable.driveFileId} IS NOT NULL
          ORDER BY ${jobDocumentsTable.createdAt} DESC
          LIMIT 1
        )`.as("permit_doc_drive_file_id"),
      })
      .from(jobsTable)
      .leftJoin(clientsTable, and(eq(jobsTable.clientId, clientsTable.id), eq(clientsTable.companyId, companyId)))
      .leftJoin(latestLeadPerClient, eq(latestLeadPerClient.convertedToClientId, jobsTable.clientId))
      .leftJoin(latestEstimatePerClient, eq(latestEstimatePerClient.clientId, jobsTable.clientId))
      .where(and(...filters))
      .orderBy(jobsTable.createdAt);

    // Pull the full crew assignment for every linked scheduled lead so
    // the Scheduled Leads card can render every assigned worker and the
    // assign-dialog re-open path can seed the multi-select instead of
    // collapsing to just the primary pointer.
    const leadIds = jobs
      .map((j) => j.leadId)
      .filter((id): id is number => typeof id === "number");
    const assignmentsMap = await getLeadAssignmentsMap(leadIds, companyId);

    res.json(
      jobs.map((j) => ({
        ...formatJob(j),
        leadAssignedWorkers: j.leadId ? assignmentsMap.get(j.leadId) ?? [] : [],
      })),
    );
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch jobs" });
  }
});

// Leads that have been signed (stage='scheduled') but have NOT yet been
// turned into a job row. Signing a quote only flips the lead's stage and
// fires the "ready to schedule" notification — it does not auto-create a
// job. The Scheduled Leads page on the frontend lists these alongside
// real jobs so the user can pull each into the calendar with one click.
//
// NB: this route MUST be registered before "/jobs/:id" or Express will
// match :id="pending-schedule" and 400/404.
router.get("/jobs/pending-schedule", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    // Most recent estimate per client, so we can link the card back to
    // the signed quote (matching the same trick GET /jobs uses).
    const latestEstimatePerClient = db
      .selectDistinctOn([estimatesTable.clientId], {
        clientId: estimatesTable.clientId,
        id: estimatesTable.id,
        notes: estimatesTable.notes,
        updatedAt: estimatesTable.updatedAt,
      })
      .from(estimatesTable)
      .where(eq(estimatesTable.companyId, companyId))
      .orderBy(estimatesTable.clientId, desc(estimatesTable.updatedAt), desc(estimatesTable.id))
      .as("latest_estimate");

    const rows = await db
      .select({
        leadId: leadsTable.id,
        clientId: leadsTable.convertedToClientId,
        firstName: clientsTable.firstName,
        lastName: clientsTable.lastName,
        rccNumber: leadsTable.rccNumber,
        address: leadsTable.address,
        phone: leadsTable.phone,
        email: leadsTable.email,
        company: leadsTable.company,
        projectType: leadsTable.projectType,
        projectedStartDate: leadsTable.projectedStartDate,
        estimatedValue: leadsTable.estimatedValue,
        assignedWorkerId: leadsTable.assignedWorkerId,
        updatedAt: leadsTable.updatedAt,
        estimateId: latestEstimatePerClient.id,
        // Use the estimate actually tied to this signed lead (match on
        // rcc_number + client + company) rather than "latest per client",
        // so a repeat client's older signed permit-required quote is not
        // misread off a newer non-permit estimate.
        permitNeeded: sql<boolean>`EXISTS (
          SELECT 1 FROM ${estimatesTable}
          WHERE ${estimatesTable.companyId} = ${companyId}
            AND ${estimatesTable.estimateNumber} = ${leadsTable.rccNumber}
            AND ${estimatesTable.clientId} = ${leadsTable.convertedToClientId}
            AND ${estimatesTable.notes} LIKE '%"permitNeeded":true%'
        )`.as("permit_needed"),
        signedAt: latestEstimatePerClient.updatedAt,
        // Pick up the existing job (if any) so we can filter it out.
        existingJobId: jobsTable.id,
      })
      .from(leadsTable)
      .leftJoin(
        clientsTable,
        and(eq(leadsTable.convertedToClientId, clientsTable.id), eq(clientsTable.companyId, companyId)),
      )
      .leftJoin(
        latestEstimatePerClient,
        eq(latestEstimatePerClient.clientId, leadsTable.convertedToClientId),
      )
      .leftJoin(
        jobsTable,
        and(eq(jobsTable.clientId, leadsTable.convertedToClientId), eq(jobsTable.companyId, companyId)),
      )
      .where(
        and(
          eq(leadsTable.companyId, companyId),
          eq(leadsTable.stage, "scheduled"),
          isNotNull(leadsTable.convertedToClientId),
          // Hide superseded leads (newer dedup'd record exists).
          sql`${leadsTable.supersededByLeadId} IS NULL`,
          // Hide leads archived when their invoice was marked Paid.
          isNull(leadsTable.archivedAt),
          // Only leads with NO existing job.
          sql`${jobsTable.id} IS NULL`,
        ),
      )
      .orderBy(desc(leadsTable.updatedAt));

    // Fetch the full crew per scheduled lead so the card shows every
    // assigned worker (with the primary marked) and the assign dialog
    // re-opens with the full set selected instead of collapsing down to
    // just the legacy primary pointer.
    const leadIds = rows.map((r) => r.leadId);
    const assignmentsMap = await getLeadAssignmentsMap(leadIds, companyId);

    const result = rows.map((r) => ({
      leadId: r.leadId,
      clientId: r.clientId,
      clientName:
        [r.firstName, r.lastName].filter(Boolean).join(" ").trim() || `Lead #${r.leadId}`,
      rccNumber: r.rccNumber,
      address: r.address,
      phone: r.phone,
      email: r.email,
      company: r.company,
      projectType: r.projectType,
      projectedStartDate: r.projectedStartDate,
      estimatedValue: r.estimatedValue,
      estimateId: r.estimateId,
      permitNeeded: !!r.permitNeeded,
      assignedWorkerId: r.assignedWorkerId,
      assignedWorkers: assignmentsMap.get(r.leadId) ?? [],
      signedAt: r.signedAt ? r.signedAt.toISOString() : null,
      updatedAt: r.updatedAt.toISOString(),
    }));

    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch pending-schedule leads" });
  }
});

// Shared rule for the date-driven "in_progress" transition. Flips every
// qualifying job (start date arrived, not archived, not already terminal or
// in_progress) to status="in_progress" for the given local `today`
// (YYYY-MM-DD). Pass a companyId to scope to one company (the on-mount
// endpoint below), or omit it to sweep every company (the daily scheduler in
// scheduler.ts, which keeps status correct even when nobody opens the app).
// Text comparison on start_date works only because it is stored YYYY-MM-DD.
export async function advanceInProgressJobs(today: string, companyId?: number): Promise<number> {
  const updated = await db
    .update(jobsTable)
    .set({ status: "in_progress", updatedAt: new Date() })
    .where(
      and(
        ...(companyId !== undefined ? [eq(jobsTable.companyId, companyId)] : []),
        isNull(jobsTable.archivedAt),
        isNotNull(jobsTable.startDate),
        sql`${jobsTable.startDate} <> ''`,
        sql`${jobsTable.startDate} <= ${today}`,
        sql`${jobsTable.status} NOT IN ('in_progress', 'completed', 'cancelled')`,
      ),
    )
    .returning({ id: jobsTable.id });
  return updated.length;
}

// Auto-advance jobs whose start date has arrived to status="in_progress".
// The "In Progress" page (jobs whose start_date <= today) calls this on
// mount so the status badge matches the page the job now lives on. This is
// a date-driven system transition — placement is decided purely by date on
// the frontend; this only keeps the persisted status label in sync. It is
// idempotent: a job is only touched once (it's skipped once already
// in_progress/completed/cancelled). NB: registered before "/jobs/:id" so
// Express doesn't match :id="advance-in-progress".
router.post("/jobs/advance-in-progress", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    // System transition — keep it out of the admin-visible audit log so a
    // routine page load doesn't spam "Created jobs advance-in-progress".
    (res.locals as { skipAudit?: boolean }).skipAudit = true;

    // "Today" in the caller's local timezone (YYYY-MM-DD) so the flip lines
    // up exactly with what the user sees on the In Progress page. Fall back
    // to the server's date if the client omits/garbles it.
    const rawToday =
      req.body && typeof req.body === "object" ? (req.body as { today?: unknown }).today : undefined;
    const today =
      typeof rawToday === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rawToday)
        ? rawToday
        : new Date().toISOString().slice(0, 10);

    const updated = await advanceInProgressJobs(today, companyId);

    res.json({ updated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to advance in-progress jobs" });
  }
});

// Scheduling a job OUTSIDE the RTP flow (the jobs-page reschedule dialog and
// calendar drag both go through the generic PUT /jobs/:id; the Scheduled
// Leads card goes through POST /jobs/from-lead) must advance the linked
// client's RTP leads to "scheduled", exactly like POST
// /rtp-leads/:leadId/schedule does. Otherwise the card LOOKS scheduled (the
// jobs page partitions by job status/date) while the lead row underneath is
// still stage "rtp" — and stage-gated actions like assigning a crew reject
// it with "Only scheduled leads can be assigned". Grouped semantics mirror
// the RTP route: every rtp lead for the same client advances together.
//
// Product decision: these paths do NOT re-check the RTP checklist gate
// (deposit/permit) the way POST /rtp-leads/:leadId/schedule does. Dating a
// job from the jobs page or calendar is the owner deliberately scheduling —
// the job lands on the calendar either way, so holding the lead back in RTP
// only creates the stuck, unassignable state this helper exists to prevent.
// The checklist gate still applies inside the RTP screen's own flow.
async function advanceRtpLeadsForDatedJob(job: {
  companyId: number;
  clientId: number | null;
  startDate: string | null;
  status: string | null;
}): Promise<void> {
  if (!job.clientId) return;
  if (!job.startDate || !job.startDate.trim()) return;
  if (job.status === "completed" || job.status === "cancelled") return;
  await db
    .update(leadsTable)
    .set({ stage: "scheduled", updatedAt: new Date() })
    .where(and(
      eq(leadsTable.companyId, job.companyId),
      eq(leadsTable.convertedToClientId, job.clientId),
      eq(leadsTable.stage, "rtp"),
    ));
}

// Promote a signed lead into a job row so it appears on the calendar.
// Idempotent: if a job already exists for the lead's client, return it
// instead of creating a duplicate.
router.post("/jobs/from-lead/:leadId", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const leadId = parseInt(req.params.leadId, 10);
    if (!Number.isInteger(leadId) || leadId <= 0) {
      return void res.status(400).json({ error: "Invalid lead id" });
    }

    const [lead] = await db
      .select()
      .from(leadsTable)
      .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)));

    if (!lead) return void res.status(404).json({ error: "Lead not found" });
    if (!lead.convertedToClientId) {
      return void res.status(404).json({ error: "Lead is not converted to a client yet" });
    }

    // The Scheduled Leads "Schedule now" card sends the date the user picked
    // so the resulting job lands on the calendar. The request body is
    // optional (older callers send none), so read it defensively and fall
    // back to the lead's projectedStartDate. Without a startDate the job is
    // created but never surfaces on the calendar (GET /schedule only emits
    // virtual entries for jobs whose startDate is set).
    const rawStartDate =
      req.body && typeof req.body === "object"
        ? (req.body as { startDate?: unknown }).startDate
        : undefined;
    const scheduledDate =
      typeof rawStartDate === "string" && rawStartDate.trim()
        ? rawStartDate.trim()
        : lead.projectedStartDate?.trim() || null;

    // Return existing job for this client if one exists — keeps this
    // endpoint safe to call from the Scheduled Leads card without
    // creating duplicates on double-click.
    const [existing] = await db
      .select({
        ...getTableColumns(jobsTable),
        clientName: sql<string>`${clientsTable.firstName} || ' ' || ${clientsTable.lastName}`.as("client_name"),
      })
      .from(jobsTable)
      .leftJoin(clientsTable, and(eq(jobsTable.clientId, clientsTable.id), eq(clientsTable.companyId, companyId)))
      .where(and(eq(jobsTable.clientId, lead.convertedToClientId), eq(jobsTable.companyId, companyId)))
      .orderBy(desc(jobsTable.createdAt))
      .limit(1);

    if (existing) {
      // Backfill the start date onto the existing job so it appears on the
      // calendar. Only set it when missing so we never clobber a date the
      // user already chose elsewhere.
      if (scheduledDate && (!existing.startDate || existing.startDate.trim() === "")) {
        const [updated] = await db
          .update(jobsTable)
          .set({ startDate: scheduledDate, updatedAt: new Date() })
          .where(and(eq(jobsTable.id, existing.id), eq(jobsTable.companyId, companyId)))
          .returning();
        await advanceRtpLeadsForDatedJob(updated);
        return void res.status(201).json(formatJob({ ...updated, clientName: existing.clientName }));
      }
      // Pure idempotent return — nothing was scheduled here, so no lead
      // stage transition. Only paths that actually WRITE a start date
      // (backfill above, creation below, PUT /jobs/:id) advance leads.
      return void res.status(201).json(formatJob(existing));
    }

    const title = lead.rccNumber
      ? `#${lead.rccNumber} — ${lead.firstName} ${lead.lastName}`.trim()
      : `${lead.firstName} ${lead.lastName}`.trim() || `Lead #${lead.id}`;

    const [job] = await db
      .insert(jobsTable)
      .values({
        companyId,
        clientId: lead.convertedToClientId,
        title,
        status: "scheduled",
        jobType: "concrete",
        address: lead.address ?? null,
        description: lead.notes ?? null,
        startDate: scheduledDate ?? null,
      } as typeof jobsTable.$inferInsert)
      .returning();

    await advanceRtpLeadsForDatedJob(job);
    res.status(201).json(formatJob({ ...job, clientName: `${lead.firstName} ${lead.lastName}`.trim() }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create job from lead" });
  }
});

router.post("/jobs", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const body = validateBody(req, res, CreateJobBody);
    if (!body) return;
    if (body.clientId) {
      if (!(await validateClientOwnership(body.clientId, companyId))) return void res.status(400).json({ error: "Client not found" });
    }
    const vals: Record<string, unknown> = { ...body, companyId };
    if (vals.squareFootage != null) vals.squareFootage = String(vals.squareFootage);
    if (vals.concreteDepth != null) vals.concreteDepth = String(vals.concreteDepth);
    if (vals.estimatedYards != null) vals.estimatedYards = String(vals.estimatedYards);
    if (vals.totalValue != null) vals.totalValue = String(vals.totalValue);
    const [job] = await db.insert(jobsTable).values(vals as typeof jobsTable.$inferInsert).returning();
    res.status(201).json(formatJob({ ...job, clientName: null }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create job" });
  }
});

router.get("/jobs/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id);
    const [job] = await db
      .select({
        ...getTableColumns(jobsTable),
        clientName: sql<string>`${clientsTable.firstName} || ' ' || ${clientsTable.lastName}`.as("client_name"),
      })
      .from(jobsTable)
      .leftJoin(clientsTable, and(eq(jobsTable.clientId, clientsTable.id), eq(clientsTable.companyId, companyId)))
      .where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));
    if (!job) return void res.status(404).json({ error: "Job not found" });
    res.json(formatJob(job));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch job" });
  }
});

router.put("/jobs/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id);
    // Validate the full PUT body — including the optimistic-concurrency
    // token — in one pass via the generated `UpdateJobBody`. The schema
    // accepts `expectedUpdatedAt` as an ISO-8601 string (the wire shape)
    // and produces a real `Date` for the handler to use.
    const parsed = validateBody(req, res, UpdateJobBody);
    if (!parsed) return;
    const { expectedUpdatedAt: expectedDate, ...body } = parsed;
    if (body.clientId) {
      if (!(await validateClientOwnership(body.clientId, companyId))) return void res.status(400).json({ error: "Client not found" });
    }

    const [oldJob] = await db.select({ status: jobsTable.status }).from(jobsTable).where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));

    const vals: Record<string, unknown> = { ...body, updatedAt: new Date() };
    if (vals.squareFootage != null) vals.squareFootage = String(vals.squareFootage);
    if (vals.concreteDepth != null) vals.concreteDepth = String(vals.concreteDepth);
    if (vals.estimatedYards != null) vals.estimatedYards = String(vals.estimatedYards);
    if (vals.totalValue != null) vals.totalValue = String(vals.totalValue);

    const whereClauses = [
      eq(jobsTable.id, id),
      eq(jobsTable.companyId, companyId),
      sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expectedDate}`,
    ];

    const [job] = await db.update(jobsTable).set(vals).where(and(...whereClauses)).returning();
    if (!job) {
      const [latest] = await db
        .select({ updatedAt: jobsTable.updatedAt })
        .from(jobsTable)
        .where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));
      if (latest) {
        return void res.status(409).json({
          error: "This job was modified by someone else. Reload to see the latest changes.",
          code: "stale_write",
          current: { updatedAt: latest.updatedAt.toISOString() },
        });
      }
      return void res.status(404).json({ error: "Job not found" });
    }

    if (vals.status === "completed" && oldJob && oldJob.status !== "completed") {
      sendJobCompletionEmail(id).catch(() => {});
    }

    // Reschedule dialog + calendar drag land here — keep the linked lead's
    // stage in sync with the now-dated job (see advanceRtpLeadsForDatedJob).
    await advanceRtpLeadsForDatedJob(job);

    res.json(formatJob({ ...job, clientName: null }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update job" });
  }
});

// ---------------------------------------------------------------------------
// Scheduled-leads prep checklist actions.
//
// Both endpoints stamp their marker column WITHOUT touching updated_at —
// the stamp is a side-channel notification record, and bumping updated_at
// would invalidate every open optimistic-concurrency token (same rule as
// deposit_email_sent_at). Re-clicking deliberately re-sends and re-stamps
// (after a reassignment or reschedule the office may want to send again).
// HTML values are escaped with the module-level escapeHtml above.

// Format a jobs.start_date text value ("YYYY-MM-DD") for email copy without
// a Date() round-trip (which would shift the day in non-UTC timezones).
const EMAIL_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
function formatStartDateForEmail(startDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(startDate.trim());
  if (!m) return startDate.trim();
  const monthName = EMAIL_MONTHS[Number(m[2]) - 1];
  if (!monthName) return startDate.trim();
  return `${monthName} ${Number(m[3])}, ${m[1]}`;
}

// The most recently updated lead for the job's client — the same linkage
// rule the GET /jobs list uses, so the checklist actions always act on the
// crew/payout the card is displaying.
async function latestLeadForJobClient(clientId: number, companyId: number) {
  const [lead] = await db
    .select({ id: leadsTable.id, email: leadsTable.email, payout: leadsTable.payout, estimatedValue: leadsTable.estimatedValue })
    .from(leadsTable)
    .where(and(eq(leadsTable.companyId, companyId), eq(leadsTable.convertedToClientId, clientId)))
    .orderBy(desc(leadsTable.updatedAt), desc(leadsTable.id))
    .limit(1);
  return lead ?? null;
}

// POST /jobs/:id/share-pay-sheet — emails the primary assigned contractor
// their pay sheet for this job (job details + THEIR payout only; other
// financials stay redacted) and stamps sub_pay_sheet_shared_at.
router.post("/jobs/:id/share-pay-sheet", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const id = parseInt(req.params.id);
    if (!Number.isSafeInteger(id)) return void res.status(400).json({ error: "Invalid job id" });

    const [job] = await db
      .select({ id: jobsTable.id, title: jobsTable.title, address: jobsTable.address, startDate: jobsTable.startDate, clientId: jobsTable.clientId })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));
    if (!job) return void res.status(404).json({ error: "Job not found" });

    const lead = await latestLeadForJobClient(job.clientId, companyId);
    const assignments = lead ? (await getLeadAssignmentsMap([lead.id], companyId)).get(lead.id) ?? [] : [];
    if (!lead || assignments.length === 0) {
      return void res.status(400).json({ error: "Assign a contractor to this job first" });
    }
    const primary = assignments.find((a) => a.isPrimary) ?? assignments[0];
    const [worker] = await db
      .select({ id: workersTable.id, name: workersTable.name, email: workersTable.email })
      .from(workersTable)
      .where(and(eq(workersTable.id, primary.workerId), eq(workersTable.companyId, companyId)));
    if (!worker || !worker.email.trim()) {
      return void res.status(400).json({ error: "The assigned contractor has no email on file" });
    }

    const payout = resolveWorkerPayout(
      lead.payout ?? null,
      lead.estimatedValue ?? null,
      await getCompanySubPayoutPercent(companyId),
    );
    const identity = await getCompanyEmailIdentity(companyId);
    const companyName = identity.displayName || "Our Team";
    const startLine = job.startDate && job.startDate.trim()
      ? formatStartDateForEmail(job.startDate)
      : "Not scheduled yet";
    const payoutLine = payout != null
      ? `$${payout.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      : "To be confirmed";
    const detailRow = (label: string, value: string) =>
      `<tr><td style="padding:6px 12px 6px 0;color:#666;">${escapeHtml(label)}</td><td style="padding:6px 0;font-weight:bold;">${escapeHtml(value)}</td></tr>`;
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 560px;">
        <p>Hi ${escapeHtml(worker.name || "there")},</p>
        <p>Here is your pay sheet for the upcoming job:</p>
        <table style="border-collapse:collapse;">
          ${detailRow("Job", job.title)}
          ${detailRow("Address", job.address?.trim() || "To be confirmed")}
          ${detailRow("Start date", startLine)}
          ${detailRow("Your payout", payoutLine)}
        </table>
        <p>Reply to this email if anything looks off.</p>
        <p>— ${escapeHtml(companyName)}</p>
      </div>`;
    await sendOutlookEmail({
      to: worker.email.trim(),
      subject: `Pay Sheet — ${job.title}`,
      html,
      companyId,
    });

    const sharedAt = new Date();
    await db
      .update(jobsTable)
      .set({ subPaySheetSharedAt: sharedAt })
      .where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));
    res.json({ subPaySheetSharedAt: sharedAt.toISOString() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to share the pay sheet" });
  }
});

// POST /jobs/:id/notify-client-schedule — emails the client that their
// project is on the calendar for job.startDate and stamps
// client_schedule_notified_at. Requires a startDate. The recipient is the
// client record's email, falling back to the linked lead's email (the
// client record is authoritative but may pre-date email capture).
router.post("/jobs/:id/notify-client-schedule", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const id = parseInt(req.params.id);
    if (!Number.isSafeInteger(id)) return void res.status(400).json({ error: "Invalid job id" });

    const [job] = await db
      .select({ id: jobsTable.id, title: jobsTable.title, address: jobsTable.address, startDate: jobsTable.startDate, clientId: jobsTable.clientId })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));
    if (!job) return void res.status(404).json({ error: "Job not found" });
    if (!job.startDate || !job.startDate.trim()) {
      return void res.status(400).json({ error: "Schedule the job before sending the client an update" });
    }

    const [client] = await db
      .select({ firstName: clientsTable.firstName, email: clientsTable.email })
      .from(clientsTable)
      .where(and(eq(clientsTable.id, job.clientId), eq(clientsTable.companyId, companyId)));
    let email = client?.email?.trim() || "";
    if (!email) {
      const lead = await latestLeadForJobClient(job.clientId, companyId);
      email = lead?.email?.trim() || "";
    }
    if (!email) {
      return void res.status(400).json({ error: "No client email on file" });
    }

    const identity = await getCompanyEmailIdentity(companyId);
    const companyName = identity.displayName || "Our Team";
    const dateText = formatStartDateForEmail(job.startDate);
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 560px;">
        <p>Hi ${escapeHtml(client?.firstName || "there")},</p>
        <p>Good news — your project <strong>${escapeHtml(job.title)}</strong> is scheduled to begin on <strong>${escapeHtml(dateText)}</strong>${job.address?.trim() ? ` at ${escapeHtml(job.address.trim())}` : ""}.</p>
        <p>We'll reach out before the start date with any final details. Reply to this email if you have questions.</p>
        <p>— ${escapeHtml(companyName)}</p>
      </div>`;
    await sendOutlookEmail({
      to: email,
      subject: `Your project is scheduled — ${companyName}`,
      html,
      companyId,
    });

    const notifiedAt = new Date();
    await db
      .update(jobsTable)
      .set({ clientScheduleNotifiedAt: notifiedAt })
      .where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));
    res.json({ clientScheduleNotifiedAt: notifiedAt.toISOString() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to send the client update" });
  }
});

// POST /jobs/:id/arrival-time — records the crew's arrival time ("HH:MM",
// 24h) for the In Progress checklist. Deliberately does NOT touch
// updated_at: it's a checklist marker, not a content edit, so it must not
// invalidate anyone's optimistic-concurrency token (same rule as the
// scheduled-checklist stamps above).
router.post("/jobs/:id/arrival-time", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const id = parseInt(req.params.id);
    if (!Number.isSafeInteger(id)) return void res.status(400).json({ error: "Invalid job id" });

    const raw = (req.body as { arrivalTime?: unknown } | undefined)?.arrivalTime;
    const arrivalTime = typeof raw === "string" ? raw.trim() : "";
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(arrivalTime)) {
      return void res.status(400).json({ error: "Enter a valid arrival time (HH:MM)" });
    }

    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));
    if (!job) return void res.status(404).json({ error: "Job not found" });

    await db
      .update(jobsTable)
      .set({ arrivalTime })
      .where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));
    res.json({ arrivalTime });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to save the arrival time" });
  }
});

// "HH:MM" (24h, as stored on the job) -> "8:00 AM" for the client email.
function formatArrivalTimeForEmail(value: string): string {
  const m = /^(\d{2}):(\d{2})$/.exec(value.trim());
  if (!m) return value;
  const h = Number(m[1]);
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m[2]} ${suffix}`;
}

// POST /jobs/:id/notify-client-arrival — emails the client the crew's saved
// arrival time and stamps arrival_notified_at. Requires an arrivalTime to
// already be set (via /jobs/:id/arrival-time). Recipient resolution mirrors
// notify-client-schedule: client record's email, falling back to the linked
// lead's email. Deliberately does NOT touch updated_at (checklist marker,
// not a content edit — must not invalidate optimistic-concurrency tokens).
router.post("/jobs/:id/notify-client-arrival", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const id = parseInt(req.params.id);
    if (!Number.isSafeInteger(id)) return void res.status(400).json({ error: "Invalid job id" });

    const [job] = await db
      .select({ id: jobsTable.id, title: jobsTable.title, address: jobsTable.address, arrivalTime: jobsTable.arrivalTime, clientId: jobsTable.clientId })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));
    if (!job) return void res.status(404).json({ error: "Job not found" });
    if (!job.arrivalTime || !job.arrivalTime.trim()) {
      return void res.status(400).json({ error: "Set the arrival time before emailing the client" });
    }

    const [client] = await db
      .select({ firstName: clientsTable.firstName, email: clientsTable.email })
      .from(clientsTable)
      .where(and(eq(clientsTable.id, job.clientId), eq(clientsTable.companyId, companyId)));
    let email = client?.email?.trim() || "";
    if (!email) {
      const lead = await latestLeadForJobClient(job.clientId, companyId);
      email = lead?.email?.trim() || "";
    }
    if (!email) {
      return void res.status(400).json({ error: "No client email on file" });
    }

    const identity = await getCompanyEmailIdentity(companyId);
    const companyName = identity.displayName || "Our Team";
    const timeText = formatArrivalTimeForEmail(job.arrivalTime.trim());
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 560px;">
        <p>Hi ${escapeHtml(client?.firstName || "there")},</p>
        <p>Just a heads-up — our crew arrives at <strong>${escapeHtml(timeText)}</strong> for your project <strong>${escapeHtml(job.title)}</strong>${job.address?.trim() ? ` at ${escapeHtml(job.address.trim())}` : ""}.</p>
        <p>Reply to this email if you have any questions.</p>
        <p>— ${escapeHtml(companyName)}</p>
      </div>`;
    await sendOutlookEmail({
      to: email,
      subject: `Crew arrival time — ${companyName}`,
      html,
      companyId,
    });

    const notifiedAt = new Date();
    await db
      .update(jobsTable)
      .set({ arrivalNotifiedAt: notifiedAt })
      .where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));
    res.json({ arrivalNotifiedAt: notifiedAt.toISOString() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to send the arrival-time email" });
  }
});

router.delete("/jobs/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id);
    const [existing] = await db.select({ id: jobsTable.id }).from(jobsTable).where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));
    if (!existing) return void res.status(404).json({ error: "Job not found" });
    await db.transaction(async (tx) => {
      await tx.update(estimatesTable).set({ jobId: null }).where(and(eq(estimatesTable.jobId, id), eq(estimatesTable.companyId, companyId)));
      await tx.update(invoicesTable).set({ jobId: null }).where(and(eq(invoicesTable.jobId, id), eq(invoicesTable.companyId, companyId)));
      await tx.update(scheduleTable).set({ jobId: null }).where(and(eq(scheduleTable.jobId, id), eq(scheduleTable.companyId, companyId)));
      await tx.delete(jobsTable).where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));
    });
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete job" });
  }
});

export type FormatJobInput = Pick<
  Job,
  | "id"
  | "title"
  | "clientId"
  | "jobType"
  | "status"
  | "description"
  | "address"
  | "city"
  | "state"
  | "startDate"
  | "endDate"
  | "squareFootage"
  | "concreteDepth"
  | "concreteMix"
  | "estimatedYards"
  | "totalValue"
  | "phase"
  | "permitCompletedAt"
  | "depositLink"
  | "permitAppSubmitted"
  | "permitApprovedOverride"
  | "depositPaidOverride"
  | "createdAt"
  | "updatedAt"
> & {
  // Scheduled-leads checklist stamps. Optional for the same reason as
  // archivedAt: single-job code paths don't select them.
  subPaySheetSharedAt?: Date | string | null;
  clientScheduleNotifiedAt?: Date | string | null;
  depositEmailSentAt?: Date | string | null;
  // In-progress checklist fields. Optional for the same reason: only the
  // list endpoint selects them. `depositsTotal` is the aggregated Payment
  // Tracker sum (Postgres returns SUM(decimal) as a string).
  arrivalTime?: string | null;
  arrivalNotifiedAt?: Date | string | null;
  depositsTotal?: string | number | null;
  clientName: string | null;
  // Soft-archive stamp (invoice marked Paid). Optional because several
  // single-job code paths (create/update) don't select it; formatJob emits
  // null for them, which is correct — a job you can still mutate from those
  // flows is by definition not archived.
  archivedAt?: Date | string | null;
  leadAddress?: string | null;
  permitNeeded?: boolean | null;
  permitDocDriveFileId?: string | null;
};

export function formatJob(j: FormatJobInput) {
  const { permitCompletedAt, ...rest } = j;
  return {
    ...rest,
    address: j.address || j.leadAddress || null,
    squareFootage: j.squareFootage != null ? Number(j.squareFootage) : null,
    concreteDepth: j.concreteDepth != null ? Number(j.concreteDepth) : null,
    estimatedYards: j.estimatedYards != null ? Number(j.estimatedYards) : null,
    totalValue: j.totalValue != null ? Number(j.totalValue) : null,
    permitNeeded: !!j.permitNeeded,
    permitDocDriveFileId: j.permitDocDriveFileId ?? null,
    depositLink: j.depositLink ?? null,
    permitAppSubmitted: !!j.permitAppSubmitted,
    permitApprovedOverride: j.permitApprovedOverride ?? null,
    depositPaidOverride: j.depositPaidOverride ?? null,
    permitCompletedAt:
      permitCompletedAt instanceof Date ? permitCompletedAt.toISOString() : (permitCompletedAt ?? null),
    archivedAt:
      j.archivedAt instanceof Date ? j.archivedAt.toISOString() : (j.archivedAt ?? null),
    arrivalTime: j.arrivalTime ?? null,
    arrivalNotifiedAt:
      j.arrivalNotifiedAt instanceof Date ? j.arrivalNotifiedAt.toISOString() : (j.arrivalNotifiedAt ?? null),
    depositsTotal: j.depositsTotal != null ? Number(j.depositsTotal) : null,
    subPaySheetSharedAt:
      j.subPaySheetSharedAt instanceof Date ? j.subPaySheetSharedAt.toISOString() : (j.subPaySheetSharedAt ?? null),
    clientScheduleNotifiedAt:
      j.clientScheduleNotifiedAt instanceof Date ? j.clientScheduleNotifiedAt.toISOString() : (j.clientScheduleNotifiedAt ?? null),
    depositEmailSentAt:
      j.depositEmailSentAt instanceof Date ? j.depositEmailSentAt.toISOString() : (j.depositEmailSentAt ?? null),
    createdAt: j.createdAt instanceof Date ? j.createdAt.toISOString() : j.createdAt,
    updatedAt: j.updatedAt instanceof Date ? j.updatedAt.toISOString() : j.updatedAt,
  };
}

export default router;
