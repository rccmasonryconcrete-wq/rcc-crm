import { Router, type IRouter } from "express";
import {
  db,
  jobsTable,
  clientsTable,
  leadsTable,
  estimatesTable,
  jobDocumentsTable,
} from "@workspace/db";
import { and, eq, isNotNull, isNull, or, sql, notInArray, inArray } from "drizzle-orm";
import { paramString } from "../lib/requireString";
import { validateBody } from "../lib/validateBody";
import { CompleteJobPermitBody } from "@workspace/api-zod";
import { buildStaleRowConflict } from "../lib/rowConcurrency";

const STALE_PERMIT_MESSAGE =
  "These permits were modified by someone else. Reload to see the latest changes.";

const router: IRouter = Router();

// GET /api/permits/pending — every open engagement whose quote has
// `permitNeeded = true` and whose permit hasn't been marked complete yet.
//
// "Source lead" is the lead whose `convertedToClientId` matches the job's
// `clientId`. The `permitNeeded` flag lives inside the estimate's `notes`
// JSON blob (see edit-quote.tsx / quote PDF generation), so we filter via a
// `LIKE` on the JSON text — same pattern the dashboard route already uses
// for `_customerRequest` drafts.
//
// Only SIGNED quotes appear here: an unsigned permit-needed quote is still
// just a proposal, so it stays out of the Permits card until the client
// signs. We detect signing by a non-empty `clientSignature` in the
// estimate's notes JSON (the same marker the signing flows write), rather
// than by lead stage, so a signed quote whose lead is still catching up in
// stage `new` isn't hidden. Rows can still carry `jobId: null` briefly; the
// permit upload / complete actions unlock once signing creates the job.
// The jobs join deliberately matches only OPEN jobs (not completed or
// cancelled) so a repeat client's finished job never hides — or attaches
// itself to — a fresh permit-needed quote.
router.get("/permits/pending", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const rows = await db
      .selectDistinctOn([leadsTable.id], {
        leadId: leadsTable.id,
        jobId: jobsTable.id,
        jobTitle: jobsTable.title,
        address: jobsTable.address,
        city: jobsTable.city,
        state: jobsTable.state,
        leadAddress: leadsTable.address,
        startDate: jobsTable.startDate,
        clientName: sql<string>`${clientsTable.firstName} || ' ' || ${clientsTable.lastName}`.as("client_name"),
        rccNumber: leadsTable.rccNumber,
        hasPermitDoc: sql<boolean>`EXISTS (
          SELECT 1 FROM ${jobDocumentsTable}
          WHERE ${jobDocumentsTable.jobId} = ${jobsTable.id}
            AND ${jobDocumentsTable.companyId} = ${companyId}
            AND ${jobDocumentsTable.category} = 'permit'
        )`.as("has_permit_doc"),
        updatedAt: jobsTable.updatedAt,
        leadUpdatedAt: leadsTable.updatedAt,
      })
      .from(leadsTable)
      .innerJoin(
        estimatesTable,
        and(
          eq(estimatesTable.companyId, leadsTable.companyId),
          eq(estimatesTable.estimateNumber, leadsTable.rccNumber),
          eq(estimatesTable.clientId, leadsTable.convertedToClientId),
        ),
      )
      .leftJoin(
        jobsTable,
        and(
          eq(jobsTable.companyId, leadsTable.companyId),
          eq(jobsTable.clientId, leadsTable.convertedToClientId),
          notInArray(jobsTable.status, ["completed", "cancelled"]),
        ),
      )
      .leftJoin(clientsTable, eq(clientsTable.id, leadsTable.convertedToClientId))
      .where(
        and(
          eq(leadsTable.companyId, companyId),
          // Stage `new` stays in the list only for signed-but-not-yet-advanced
          // leads (the signature filter below gates entry); rtp/scheduled
          // cover the normal post-signing pipeline.
          inArray(leadsTable.stage, ["new", "rtp", "scheduled"]),
          isNotNull(leadsTable.rccNumber),
          isNotNull(leadsTable.convertedToClientId),
          // Job-less rows (no open job yet) are pending by definition; rows
          // with an open job are pending until that job's permit completes.
          or(isNull(jobsTable.id), isNull(jobsTable.permitCompletedAt)),
          sql`${estimatesTable.notes} LIKE '%"permitNeeded":true%'`,
          // Signed quotes only: signing writes a non-empty clientSignature
          // into the quote-data notes. Unsigned quotes must not surface
          // under the Permits dropdown.
          sql`${estimatesTable.notes} LIKE '%"clientSignature":"%'`,
          sql`${estimatesTable.notes} NOT LIKE '%"clientSignature":""%'`,
        ),
      )
      // DISTINCT ON (leads.id) — prefer the newest open job when a client
      // somehow has more than one.
      .orderBy(leadsTable.id, sql`${jobsTable.id} DESC NULLS LAST`);

    const formatted = rows
      .map((r) => {
        const jobAddress = [r.address, r.city, r.state].filter(Boolean).join(", ");
        const updatedAt = r.jobId != null ? r.updatedAt : r.leadUpdatedAt;
        return {
          leadId: r.leadId,
          jobId: r.jobId ?? null,
          jobTitle: r.jobTitle ?? null,
          clientName: r.clientName ?? "Unknown client",
          address: jobAddress || r.leadAddress || null,
          startDate: r.startDate ?? null,
          rccNumber: r.rccNumber,
          hasPermitDoc: !!r.hasPermitDoc,
          updatedAt: updatedAt instanceof Date ? updatedAt.toISOString() : updatedAt,
        };
      })
      .sort((a, b) => {
        const ad = a.startDate ?? "9999-99-99";
        const bd = b.startDate ?? "9999-99-99";
        if (ad < bd) return -1;
        if (ad > bd) return 1;
        return a.leadId - b.leadId;
      });

    res.json(formatted);
  } catch (err) {
    console.error("List pending permits error:", err);
    res.status(500).json({ error: "Failed to load pending permits" });
  }
});

// POST /api/jobs/:jobId/permit/complete — flip `permitCompletedAt` to
// now() once an admin checks the row off in the dashboard. We refuse to
// complete the task unless at least one permit-category job_documents row
// already exists, so completion always has a document behind it.
router.post("/jobs/:jobId/permit/complete", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    if (!Number.isFinite(jobId) || jobId <= 0) {
      return void res.status(400).json({ error: "Invalid jobId" });
    }

    const parsed = validateBody(req, res, CompleteJobPermitBody);
    if (!parsed) return;
    const expectedDate = parsed.expectedUpdatedAt;

    const [job] = await db
      .select({ id: jobsTable.id, permitCompletedAt: jobsTable.permitCompletedAt })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)));
    if (!job) return void res.status(404).json({ error: "Job not found" });

    // Idempotent short-circuit: if the permit was already completed (by us or
    // by the admin who beat us to the click), return the existing timestamp
    // instead of forcing the caller to handle a 409. This matches the
    // pre-concurrency-token behavior callers already rely on.
    if (job.permitCompletedAt) {
      return void res.json({
        success: true,
        permitCompletedAt: job.permitCompletedAt instanceof Date
          ? job.permitCompletedAt.toISOString()
          : job.permitCompletedAt,
      });
    }

    const [doc] = await db
      .select({ id: jobDocumentsTable.id })
      .from(jobDocumentsTable)
      .where(
        and(
          eq(jobDocumentsTable.jobId, jobId),
          eq(jobDocumentsTable.companyId, companyId),
          eq(jobDocumentsTable.category, "permit"),
        ),
      )
      .limit(1);
    if (!doc) {
      return void res.status(400).json({
        error: "Upload a permit document before marking the permit complete.",
      });
    }

    // Optimistic-concurrency: only flip permitCompletedAt + updatedAt if the
    // job's updatedAt still matches what the caller saw. Two admins clicking
    // the green check at nearly the same time will now race here — the loser
    // gets a 409 stale_write envelope (same shape as every other mutation
    // endpoint) instead of silently bumping updated_at a second time.
    const newUpdatedAt = new Date();
    const [updated] = await db
      .update(jobsTable)
      .set({ permitCompletedAt: newUpdatedAt, updatedAt: newUpdatedAt })
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expectedDate}`,
      ))
      .returning({ permitCompletedAt: jobsTable.permitCompletedAt });

    if (!updated) {
      const stale = await buildStaleRowConflict(jobsTable, jobId, companyId, STALE_PERMIT_MESSAGE);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    res.json({
      success: true,
      permitCompletedAt: updated.permitCompletedAt instanceof Date
        ? updated.permitCompletedAt.toISOString()
        : updated.permitCompletedAt,
    });
  } catch (err) {
    console.error("Complete permit error:", err);
    res.status(500).json({ error: "Failed to mark permit complete" });
  }
});

export default router;
