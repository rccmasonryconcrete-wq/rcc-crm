import { Router, type IRouter, type Request } from "express";
import {
  db,
  jobsTable,
  leadsTable,
  clientsTable,
  estimatesTable,
  jobDocumentsTable,
  jobDepositsTable,
  notificationsTable,
} from "@workspace/db";
import { sendQuoteSignedDepositRequest } from "../lib/quoteSignedEmail";
import { buildSignedQuotePdf } from "../lib/buildQuotePdf";
import { createPlatUploadLinkIfPermitNeeded } from "../lib/platUpload";
// Trusted variant only: the deposit email embeds a credential-bearing
// plat-upload token link, so the base URL must come from the allowlist
// (PUBLIC_APP_ORIGIN / Replit domains), never raw forwarded headers.
import { getTrustedPublicBaseUrl } from "../lib/publicBaseUrl";
import { and, or, eq, sql, isNull, isNotNull, desc } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { paramString } from "../lib/requireString";
import { validateBody } from "../lib/validateBody";
import { buildStaleRowConflict } from "../lib/rowConcurrency";
import { UpdateRtpChecklistBody, ScheduleRtpLeadBody } from "@workspace/api-zod";

const STALE_RTP_MESSAGE =
  "This row was modified by someone else. Reload to see the latest changes.";

// The "25% deposit paid?" box auto-checks once recorded deposits reach this
// fraction of the quote total. Kept as a single constant so the list endpoint
// and the schedule guard agree on what "paid" means.
import { computeDepositAuto } from "../lib/depositAuto";

const router: IRouter = Router();

// Manual deposit-email re-send is admin-only. Worker tokens (including
// PM/foreman) are rejected — mirrors the isAdmin pattern used in
// payroll.ts / audit-log.ts / workers.ts.
function isAdmin(req: Request): boolean {
  const id = req.user?.id ?? "";
  return !!req.user && !String(id).startsWith("worker:");
}

// Correlated scalar/EXISTS subqueries keep one row per lead (no fan-out from
// joining estimates/deposits). They are used by the schedule guard, which
// operates on a single lead at a time so running them once is cheap. The list
// endpoint instead uses set-based grouped joins (see buildRtpLeadSubqueries)
// so it doesn't re-run these once per row as the lead count grows.
function permitNeededExpr() {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM estimates e
    WHERE e.company_id = ${leadsTable.companyId}
      AND e.estimate_number = ${leadsTable.rccNumber}
      AND e.client_id = ${leadsTable.convertedToClientId}
      AND e.notes LIKE '%"permitNeeded":true%'
  )`;
}

function depositsTotalExpr(companyId: number) {
  return sql<string>`COALESCE((
    SELECT SUM(jd.amount) FROM job_deposits jd
    WHERE jd.job_id = ${jobsTable.id}
      AND jd.company_id = ${companyId}
  ), 0)`;
}

// Set-based replacements for the list endpoint's per-row correlated subqueries.
// Each is a grouped aggregate computed once for the whole company and LEFT
// JOINed onto the result, so the planner can scan each source table a single
// time instead of re-running an EXISTS/scalar subquery for every lead row.
// Built with a connection-less QueryBuilder so they compose into the one
// top-level db.selectDistinctOn(...) below. Grouping keys are unique per join
// target (estimate_number is unique per company; job_id is the deposits/docs
// key), so no fan-out is introduced and one-row-per-lead behavior is preserved.
function buildRtpLeadSubqueries(companyId: number) {
  const qb = new QueryBuilder();

  // permitNeeded: was an EXISTS over estimates matching the lead's rcc number +
  // client. bool_or collapses any matching estimate into a single boolean.
  const permitNeededSub = qb
    .select({
      companyId: estimatesTable.companyId,
      estimateNumber: estimatesTable.estimateNumber,
      clientId: estimatesTable.clientId,
      permitNeeded: sql<boolean>`bool_or(${estimatesTable.notes} LIKE '%"permitNeeded":true%')`.as("permit_needed"),
    })
    .from(estimatesTable)
    .where(eq(estimatesTable.companyId, companyId))
    .groupBy(estimatesTable.companyId, estimatesTable.estimateNumber, estimatesTable.clientId)
    .as("permit_needed_sub");

  // Permit documents: presence (hasPermitDoc) plus the most recent non-null
  // drive file id (permitDocDriveFileId, the old ORDER BY created_at DESC, id
  // DESC LIMIT 1) folded into one grouped pass per job.
  const permitDocsSub = qb
    .select({
      jobId: jobDocumentsTable.jobId,
      permitDocDriveFileId: sql<string | null>`(array_agg(${jobDocumentsTable.driveFileId} ORDER BY ${jobDocumentsTable.createdAt} DESC, ${jobDocumentsTable.id} DESC) FILTER (WHERE ${jobDocumentsTable.driveFileId} IS NOT NULL))[1]`.as("permit_doc_drive_file_id"),
    })
    .from(jobDocumentsTable)
    .where(and(eq(jobDocumentsTable.companyId, companyId), eq(jobDocumentsTable.category, "permit")))
    .groupBy(jobDocumentsTable.jobId)
    .as("permit_docs_sub");

  // depositsTotal: SUM of deposits per job (was a COALESCE'd scalar subquery).
  const depositsSub = qb
    .select({
      jobId: jobDepositsTable.jobId,
      depositsTotal: sql<string>`SUM(${jobDepositsTable.amount})`.as("deposits_total"),
    })
    .from(jobDepositsTable)
    .where(eq(jobDepositsTable.companyId, companyId))
    .groupBy(jobDepositsTable.jobId)
    .as("deposits_sub");

  return { permitNeededSub, permitDocsSub, depositsSub };
}

// Shared list query for GET /rtp-leads and GET /awaiting-permit-leads. Both
// return the same row shape; they differ only in which leads qualify:
//
// - "rtp": leads at stage "rtp" that are NOT awaiting a submitted permit,
//   plus leads at stage "scheduled" whose required permit is outstanding but
//   whose application hasn't been submitted yet (still needs office action).
// - "awaiting-permit": leads at stage "rtp" or "scheduled" whose quote needs
//   a permit, whose application IS submitted, and whose permit is not yet
//   effectively approved (no permitCompletedAt and no positive override).
//   These are "out of our hands" (waiting on the city), so they leave the
//   RTP list until the permit is approved — at which point they flow back
//   into the normal RTP/scheduling views.
async function queryRtpLeadRows(companyId: number, mode: "rtp" | "awaiting-permit") {
  const { permitNeededSub, permitDocsSub, depositsSub } = buildRtpLeadSubqueries(companyId);

  const permitNeededVal = sql`COALESCE(${permitNeededSub.permitNeeded}, false)`;
  // Effective "permit approved": the manual override wins when set, else the
  // auto value (permitCompletedAt IS NOT NULL).
  const permitApprovedVal = sql`COALESCE(${jobsTable.permitApprovedOverride}, ${jobsTable.permitCompletedAt} IS NOT NULL)`;
  // "Awaiting permit": permit needed + application submitted + not yet
  // effectively approved. The city has the ball, not the office.
  const awaitingPermit = and(
    sql`${permitNeededVal} = true`,
    eq(jobsTable.permitAppSubmitted, true),
    sql`${permitApprovedVal} = false`,
  )!;

  const stageFilter =
    mode === "awaiting-permit"
      ? and(
          or(eq(leadsTable.stage, "rtp"), eq(leadsTable.stage, "scheduled")),
          awaitingPermit,
        )
      : or(
          // RTP-stage leads stay here until their permit app is submitted;
          // once submitted (and while unapproved) they move to Awaiting Permit.
          and(eq(leadsTable.stage, "rtp"), sql`NOT (${awaitingPermit})`),
          // Scheduled leads only re-surface here while a required permit
          // still needs the office to ACT (application not yet submitted).
          // Submitted-but-unapproved ones live in the Awaiting Permit tab.
          and(
            eq(leadsTable.stage, "scheduled"),
            sql`${permitNeededVal} = true`,
            sql`${permitApprovedVal} = false`,
            eq(jobsTable.permitAppSubmitted, false),
          ),
        );

  return db
      .selectDistinctOn([leadsTable.id], {
        leadId: leadsTable.id,
        jobId: jobsTable.id,
        jobTitle: jobsTable.title,
        stage: leadsTable.stage,
        rtpEnteredAt: leadsTable.rtpEnteredAt,
        leadCreatedAt: leadsTable.createdAt,
        rccNumber: leadsTable.rccNumber,
        address: jobsTable.address,
        city: jobsTable.city,
        state: jobsTable.state,
        clientName: sql<string>`${clientsTable.firstName} || ' ' || ${clientsTable.lastName}`.as("client_name"),
        depositLink: jobsTable.depositLink,
        permitAppSubmitted: jobsTable.permitAppSubmitted,
        permitApprovedOverride: jobsTable.permitApprovedOverride,
        depositPaidOverride: jobsTable.depositPaidOverride,
        permitCompletedAt: jobsTable.permitCompletedAt,
        permitNeeded: sql<boolean>`COALESCE(${permitNeededSub.permitNeeded}, false)`.as("permit_needed"),
        // A matching row in the permit-docs subquery means the job has at least
        // one permit document (mirrors the old EXISTS check).
        hasPermitDoc: sql<boolean>`${permitDocsSub.jobId} IS NOT NULL`.as("has_permit_doc"),
        permitDocDriveFileId: permitDocsSub.permitDocDriveFileId,
        depositsTotal: sql<string>`COALESCE(${depositsSub.depositsTotal}, 0)`.as("deposits_total"),
        totalValue: jobsTable.totalValue,
        depositEmailSentAt: jobsTable.depositEmailSentAt,
        updatedAt: jobsTable.updatedAt,
      })
      .from(leadsTable)
      .innerJoin(
        jobsTable,
        and(
          eq(jobsTable.companyId, leadsTable.companyId),
          eq(jobsTable.clientId, leadsTable.convertedToClientId),
        ),
      )
      .leftJoin(clientsTable, eq(clientsTable.id, jobsTable.clientId))
      .leftJoin(
        permitNeededSub,
        and(
          eq(permitNeededSub.companyId, leadsTable.companyId),
          eq(permitNeededSub.estimateNumber, leadsTable.rccNumber),
          eq(permitNeededSub.clientId, leadsTable.convertedToClientId),
        ),
      )
      .leftJoin(permitDocsSub, eq(permitDocsSub.jobId, jobsTable.id))
      .leftJoin(depositsSub, eq(depositsSub.jobId, jobsTable.id))
      .where(
        and(
          eq(leadsTable.companyId, companyId),
          isNull(leadsTable.archivedAt),
          isNotNull(leadsTable.convertedToClientId),
          stageFilter,
        ),
      )
      .orderBy(leadsTable.id, desc(jobsTable.createdAt));
}

// Map a raw list-query row to the API response shape: derived "effective"
// checklist values (auto value unless an override is set), display address,
// readiness flag, and ISO timestamps.
function formatRtpRow(r: Awaited<ReturnType<typeof queryRtpLeadRows>>[number]) {
      const depositsTotal = Number(r.depositsTotal ?? 0);
      const quoteTotal = r.totalValue != null ? Number(r.totalValue) : null;
      const permitAutoApproved = r.permitCompletedAt != null;
      const { depositThreshold, depositAutoPaid } = computeDepositAuto(depositsTotal, quoteTotal);
      const permitApproved = r.permitApprovedOverride ?? permitAutoApproved;
      const depositPaid = r.depositPaidOverride ?? depositAutoPaid;
      const permitNeeded = !!r.permitNeeded;
      // Required to schedule: deposit always; permit columns only when the
      // quote actually needs a permit.
      const readyToSchedule = depositPaid && (!permitNeeded || (!!r.permitAppSubmitted && permitApproved));
      return {
        leadId: r.leadId,
        jobId: r.jobId,
        jobTitle: r.jobTitle,
        stage: r.stage,
        // Urgency timer anchor: when the lead entered RTP. Legacy leads that
        // pre-date the column fall back to the lead's creation time.
        rtpEnteredAt: (() => {
          const v = r.rtpEnteredAt ?? r.leadCreatedAt;
          return v instanceof Date ? v.toISOString() : v ?? null;
        })(),
        clientName: r.clientName ?? "Unknown client",
        rccNumber: r.rccNumber,
        address: [r.address, r.city, r.state].filter(Boolean).join(", ") || null,
        permitNeeded,
        depositLink: r.depositLink ?? null,
        permitAppSubmitted: !!r.permitAppSubmitted,
        permitApprovedOverride: r.permitApprovedOverride ?? null,
        depositPaidOverride: r.depositPaidOverride ?? null,
        permitAutoApproved,
        depositAutoPaid,
        permitApproved,
        depositPaid,
        hasPermitDoc: !!r.hasPermitDoc,
        permitDocDriveFileId: r.permitDocDriveFileId ?? null,
        depositsTotal,
        quoteTotal,
        depositThreshold,
        readyToSchedule,
        depositEmailSentAt:
          r.depositEmailSentAt instanceof Date
            ? r.depositEmailSentAt.toISOString()
            : r.depositEmailSentAt ?? null,
        updatedAt: r.updatedAt instanceof Date ? r.updatedAt.toISOString() : r.updatedAt,
      };
}

// GET /api/rtp-leads — one row per lead still needing office action in the
// RTP pipeline: rtp-stage leads (minus those whose submitted permit is
// waiting on the city — see /awaiting-permit-leads), plus scheduled leads
// whose required permit application hasn't been submitted yet. Returns both
// the raw checklist columns and the derived "effective" values plus a
// concurrency token (the job's updatedAt) for the PATCH below.
router.get("/rtp-leads", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const rows = await queryRtpLeadRows(companyId, "rtp");
    res.json(rows.map(formatRtpRow));
  } catch (err) {
    console.error("List RTP leads error:", err);
    res.status(500).json({ error: "Failed to load RTP leads" });
  }
});

// GET /api/awaiting-permit-leads — leads (rtp or scheduled) whose permit
// application is submitted but not yet approved. Shown under the Awaiting
// Permit tab on the Scheduled Leads page; excluded from the RTP list above.
router.get("/awaiting-permit-leads", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const rows = await queryRtpLeadRows(companyId, "awaiting-permit");
    res.json(rows.map(formatRtpRow));
  } catch (err) {
    console.error("List awaiting-permit leads error:", err);
    res.status(500).json({ error: "Failed to load awaiting-permit leads" });
  }
});

// PATCH /api/jobs/:jobId/rtp-checklist — update the manual checklist fields on
// a job (deposit link, "permit app submitted?" checkbox, and the two override
// flags). Optimistic-concurrency guarded against the job's updatedAt. A null
// override clears it (the box falls back to the auto-tracked value). The
// "Permit Approved?" auto value and the doc-gated completion still go through
// POST /jobs/:jobId/permit/complete so the dashboard stays two-way synced.
router.patch("/jobs/:jobId/rtp-checklist", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    if (!Number.isFinite(jobId) || jobId <= 0) {
      return void res.status(400).json({ error: "Invalid jobId" });
    }

    const body = validateBody(req, res, UpdateRtpChecklistBody);
    if (!body) return;

    const [job] = await db
      .select({
        id: jobsTable.id,
        clientId: jobsTable.clientId,
        depositLink: jobsTable.depositLink,
        depositEmailSentAt: jobsTable.depositEmailSentAt,
      })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)));
    if (!job) return void res.status(404).json({ error: "Job not found" });

    const newUpdatedAt = new Date();
    const setValues: Record<string, unknown> = { updatedAt: newUpdatedAt };
    if (body.depositLink !== undefined) setValues.depositLink = body.depositLink;
    if (body.permitAppSubmitted !== undefined) setValues.permitAppSubmitted = body.permitAppSubmitted;
    if (body.permitApprovedOverride !== undefined) setValues.permitApprovedOverride = body.permitApprovedOverride;
    if (body.depositPaidOverride !== undefined) setValues.depositPaidOverride = body.depositPaidOverride;

    const [updated] = await db
      .update(jobsTable)
      .set(setValues)
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${body.expectedUpdatedAt}`,
      ))
      .returning({ updatedAt: jobsTable.updatedAt });

    if (!updated) {
      const stale = await buildStaleRowConflict(jobsTable, jobId, companyId, STALE_RTP_MESSAGE);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    // Combined "thanks for signing + 25% deposit request" email. Fires only
    // when the deposit link transitions empty -> non-empty AND the job has
    // never been emailed (deposit_email_sent_at IS NULL), so edits, clears,
    // and re-entries never re-send. Isolated so an email hiccup can never
    // break the checklist save.
    const oldLink = (job.depositLink ?? "").trim();
    const newLink = typeof body.depositLink === "string" ? body.depositLink.trim() : "";
    if (
      body.depositLink !== undefined &&
      oldLink === "" &&
      newLink !== "" &&
      job.depositEmailSentAt == null
    ) {
      try {
        await sendDepositRequestEmailForJob(
          companyId,
          jobId,
          job.clientId,
          newLink,
          getTrustedPublicBaseUrl(req),
        );
      } catch (emailErr) {
        console.error(
          `[RTP] Failed to send deposit-request email for job ${jobId}:`,
          emailErr,
        );
      }
    }

    res.json({
      success: true,
      updatedAt: updated.updatedAt instanceof Date ? updated.updatedAt.toISOString() : updated.updatedAt,
    });
  } catch (err) {
    console.error("Update RTP checklist error:", err);
    res.status(500).json({ error: "Failed to update RTP checklist" });
  }
});

// Resolve the recipient + signed quote for a job and send the combined
// thank-you/deposit email, stamping jobs.deposit_email_sent_at only when the
// send actually succeeded (a failed send stays re-sendable by clearing and
// re-entering the link). If no email can be resolved (client record first,
// then the email captured on the quote — they can differ), surfaces an admin
// notification instead of failing silently; the marker stays unset.
async function sendDepositRequestEmailForJob(
  companyId: number,
  jobId: number,
  clientId: number,
  depositLink: string,
  publicBaseUrl: string,
): Promise<boolean> {
  const [client] = await db
    .select({
      id: clientsTable.id,
      email: clientsTable.email,
      firstName: clientsTable.firstName,
      lastName: clientsTable.lastName,
    })
    .from(clientsTable)
    .where(and(eq(clientsTable.id, clientId), eq(clientsTable.companyId, companyId)));

  // The latest signed quote for this client — the one the customer signed to
  // land in RTP. Used both for the PDF attachment and the quote-email
  // fallback. LIKE match on the notes JSON mirrors the permits page's
  // signed-only filter.
  const [signedEstimate] = await db
    .select()
    .from(estimatesTable)
    .where(
      and(
        eq(estimatesTable.companyId, companyId),
        eq(estimatesTable.clientId, clientId),
        sql`${estimatesTable.notes} LIKE '%"clientSignature":"%'`,
      ),
    )
    .orderBy(desc(estimatesTable.updatedAt), desc(estimatesTable.id))
    .limit(1);

  let quoteData: Record<string, unknown> = {};
  if (signedEstimate) {
    try {
      const parsed =
        typeof signedEstimate.notes === "string" ? JSON.parse(signedEstimate.notes) : null;
      if (parsed && parsed._quoteData) quoteData = parsed;
    } catch {}
  }

  const recipientEmail =
    (client?.email && client.email.trim()) ||
    (typeof quoteData.clientEmail === "string" ? quoteData.clientEmail.trim() : "");
  const recipientName =
    (typeof quoteData.clientName === "string" ? quoteData.clientName.trim() : "") ||
    (client ? `${client.firstName ?? ""} ${client.lastName ?? ""}`.trim() : "");

  if (!recipientEmail) {
    const clientName = recipientName || "The client";
    const title = `Deposit link saved — ${clientName} has no email on file`;
    // Deterministic title + select-then-insert dedup so repeated saves don't
    // stack duplicate alerts (mirrors the job-reminder no-email pattern).
    const [existing] = await db
      .select({ id: notificationsTable.id })
      .from(notificationsTable)
      .where(
        and(
          eq(notificationsTable.companyId, companyId),
          eq(notificationsTable.type, "deposit_request_no_email"),
          eq(notificationsTable.relatedType, "client"),
          eq(notificationsTable.relatedId, clientId),
          eq(notificationsTable.title, title),
        ),
      );
    if (!existing) {
      await db.insert(notificationsTable).values({
        companyId,
        type: "deposit_request_no_email",
        title,
        message: `${clientName} has no email on file, so the thank-you + 25% deposit request email was not sent. Send them the deposit link another way, or add their email to the client record and re-enter the link.`,
        relatedType: "client",
        relatedId: clientId,
      });
    }
    console.warn(
      `[RTP] No client email for job ${jobId} — deposit-request email skipped, admins notified.`,
    );
    return false;
  }

  // Attach the signed quote copy when we can render it — best-effort, the
  // email still goes out without an attachment on failure.
  const quotePdf = signedEstimate
    ? await buildSignedQuotePdf(signedEstimate, recipientName)
    : null;

  // Permit-flagged quotes: mint a public plat-of-survey upload link so the
  // combined email can ask the customer to send it right away. Null when the
  // quote isn't permit-flagged (or on any failure) — the helper is fully
  // self-isolating so it can never block the deposit email.
  const platUploadUrl = signedEstimate
    ? await createPlatUploadLinkIfPermitNeeded({
        companyId,
        estimateId: signedEstimate.id,
        clientId,
        quoteData,
        baseUrl: publicBaseUrl,
      })
    : null;

  const sent = await sendQuoteSignedDepositRequest({
    companyId,
    toEmail: recipientEmail,
    clientName: recipientName,
    depositLink,
    quotePdf,
    platUploadUrl,
  });

  if (sent) {
    // Stamp the once-only marker. Deliberately does NOT touch updated_at so
    // the optimistic-concurrency token the client just received stays valid.
    await db
      .update(jobsTable)
      .set({ depositEmailSentAt: new Date() })
      .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)));
  }
  return sent;
}

// POST /api/jobs/:jobId/resend-deposit-email — admin-only manual re-send of
// the combined thank-you + 25% deposit request email using the job's CURRENT
// deposit link. Exists for "customer lost the email / office wants to nudge"
// cases; it deliberately bypasses the once-only deposit_email_sent_at guard
// (the automatic empty→non-empty trigger and its marker are unchanged). Uses
// the same helper, so the no-email fallback still surfaces the existing admin
// notification instead of failing silently; a successful send re-stamps the
// marker with the new send time.
router.post("/jobs/:jobId/resend-deposit-email", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    if (!isAdmin(req)) return void res.status(403).json({ error: "Admin access required" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    if (!Number.isFinite(jobId) || jobId <= 0) {
      return void res.status(400).json({ error: "Invalid jobId" });
    }

    const [job] = await db
      .select({
        id: jobsTable.id,
        clientId: jobsTable.clientId,
        depositLink: jobsTable.depositLink,
      })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)));
    if (!job) return void res.status(404).json({ error: "Job not found" });

    const depositLink = (job.depositLink ?? "").trim();
    if (!depositLink) {
      return void res.status(400).json({
        error: "This job has no deposit link yet. Save a deposit link first.",
      });
    }
    if (job.clientId == null) {
      return void res.status(400).json({ error: "This job has no linked client." });
    }

    const sent = await sendDepositRequestEmailForJob(
      companyId,
      jobId,
      job.clientId,
      depositLink,
      getTrustedPublicBaseUrl(req),
    );

    res.json({ success: true, sent });
  } catch (err) {
    console.error("Re-send deposit email error:", err);
    res.status(500).json({ error: "Failed to re-send deposit email" });
  }
});

// POST /api/rtp-leads/:leadId/schedule — final step of the RTP pipeline: set
// the job's start date and advance the lead from "rtp" to "scheduled". Guards
// that the required checklist boxes are actually satisfied (server-side mirror
// of the UI gate) so a lead can't skip the pipeline. Runs in a transaction so
// the job date + lead stage move together.
router.post("/rtp-leads/:leadId/schedule", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const leadId = parseInt(paramString(req.params.leadId, "leadId"), 10);
    if (!Number.isFinite(leadId) || leadId <= 0) {
      return void res.status(400).json({ error: "Invalid leadId" });
    }

    const body = validateBody(req, res, ScheduleRtpLeadBody);
    if (!body) return;

    const result = await db.transaction(async (tx) => {
      const [lead] = await tx
        .select({
          id: leadsTable.id,
          convertedToClientId: leadsTable.convertedToClientId,
        })
        .from(leadsTable)
        .where(and(
          eq(leadsTable.id, leadId),
          eq(leadsTable.companyId, companyId),
          eq(leadsTable.stage, "rtp"),
        ))
        .for("update");
      if (!lead) return { status: 404 as const, error: "RTP lead not found" };
      if (!lead.convertedToClientId) {
        return { status: 400 as const, error: "Lead has no linked client/job" };
      }

      const [row] = await tx
        .selectDistinctOn([jobsTable.id], {
          jobId: jobsTable.id,
          updatedAt: jobsTable.updatedAt,
          permitAppSubmitted: jobsTable.permitAppSubmitted,
          permitApprovedOverride: jobsTable.permitApprovedOverride,
          depositPaidOverride: jobsTable.depositPaidOverride,
          permitCompletedAt: jobsTable.permitCompletedAt,
          permitNeeded: permitNeededExpr().as("permit_needed"),
          depositsTotal: depositsTotalExpr(companyId).as("deposits_total"),
          totalValue: jobsTable.totalValue,
        })
        .from(jobsTable)
        .innerJoin(leadsTable, and(
          eq(leadsTable.companyId, jobsTable.companyId),
          eq(leadsTable.convertedToClientId, jobsTable.clientId),
        ))
        .where(and(
          eq(jobsTable.companyId, companyId),
          eq(jobsTable.clientId, lead.convertedToClientId),
          eq(leadsTable.id, leadId),
        ))
        .orderBy(jobsTable.id, desc(jobsTable.createdAt));
      if (!row) return { status: 404 as const, error: "Job for lead not found" };

      const permitNeeded = !!row.permitNeeded;
      const permitApproved = row.permitApprovedOverride ?? (row.permitCompletedAt != null);
      const { depositAutoPaid } = computeDepositAuto(
        Number(row.depositsTotal ?? 0),
        row.totalValue != null ? Number(row.totalValue) : null,
      );
      const depositPaid = row.depositPaidOverride ?? depositAutoPaid;
      const ready = depositPaid && (!permitNeeded || (!!row.permitAppSubmitted && permitApproved));
      if (!ready) {
        return {
          status: 400 as const,
          error: "Complete the required checklist items before scheduling.",
        };
      }

      const newUpdatedAt = new Date();
      await tx
        .update(jobsTable)
        .set({ startDate: body.startDate, updatedAt: newUpdatedAt })
        .where(and(eq(jobsTable.id, row.jobId), eq(jobsTable.companyId, companyId)));

      // A customer can have multiple quotes/leads that all link to this one
      // job (the RTP list groups them into a single checklist row). Advance
      // every RTP lead for the same client so a grouped sibling doesn't reappear
      // in RTP after its job has already been scheduled.
      await tx
        .update(leadsTable)
        .set({ stage: "scheduled", updatedAt: newUpdatedAt })
        .where(and(
          eq(leadsTable.companyId, companyId),
          eq(leadsTable.convertedToClientId, lead.convertedToClientId),
          eq(leadsTable.stage, "rtp"),
        ));

      return { status: 200 as const, jobId: row.jobId };
    });

    if (result.status !== 200) {
      return void res.status(result.status).json({ error: result.error });
    }
    res.json({ success: true, jobId: result.jobId });
  } catch (err) {
    console.error("Schedule RTP lead error:", err);
    res.status(500).json({ error: "Failed to schedule RTP lead" });
  }
});

// POST /api/jobs/:jobId/move-back-to-rtp — inverse of the schedule step: pull
// a scheduled (or auto-advanced in-progress) job back into the RTP pipeline.
// Clears the job's start date, resets its status to "pending", and reverts
// every "scheduled" lead for the same client back to "rtp" (mirror of the
// grouped advance in the schedule endpoint). Completed jobs are refused —
// finished work should not silently reappear in the pipeline.
router.post("/jobs/:jobId/move-back-to-rtp", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    if (!Number.isFinite(jobId) || jobId <= 0) {
      return void res.status(400).json({ error: "Invalid jobId" });
    }

    const result = await db.transaction(async (tx) => {
      const [job] = await tx
        .select({
          id: jobsTable.id,
          clientId: jobsTable.clientId,
          status: jobsTable.status,
        })
        .from(jobsTable)
        .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)))
        .for("update");
      if (!job) return { status: 404 as const, error: "Job not found" };
      if (job.status === "completed") {
        return { status: 400 as const, error: "Completed jobs cannot be moved back to RTP." };
      }

      const newUpdatedAt = new Date();
      await tx
        .update(jobsTable)
        .set({ startDate: null, status: "pending", updatedAt: newUpdatedAt })
        .where(and(eq(jobsTable.id, job.id), eq(jobsTable.companyId, companyId)));

      if (job.clientId != null) {
        await tx
          .update(leadsTable)
          .set({ stage: "rtp", rtpEnteredAt: new Date(), updatedAt: newUpdatedAt })
          .where(and(
            eq(leadsTable.companyId, companyId),
            eq(leadsTable.convertedToClientId, job.clientId),
            eq(leadsTable.stage, "scheduled"),
          ));
      }

      return { status: 200 as const, jobId: job.id };
    });

    if (result.status !== 200) {
      return void res.status(result.status).json({ error: result.error });
    }
    res.json({ success: true, jobId: result.jobId });
  } catch (err) {
    console.error("Move job back to RTP error:", err);
    res.status(500).json({ error: "Failed to move job back to RTP" });
  }
});

export default router;
