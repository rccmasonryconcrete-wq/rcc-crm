import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { db, leadsTable, clientsTable, jobsTable, scheduleTable, estimatesTable, invoicesTable, auditLogTable } from "@workspace/db";
import { and, eq, sql, desc, inArray, isNull, or } from "drizzle-orm";
import { randomBytes } from "crypto";
import { getSessionId, getSession } from "../lib/auth";
import { acquireClientDedupLock, findExistingClient } from "../lib/dedup";
import { advanceSignedLead, findSignedLeadMatch } from "../lib/advanceSignedLead";
import { hasLeadDeletionTombstone, type DbOrTx } from "../lib/leadTombstones";
import { z } from "zod/v4";

const router: IRouter = Router();

// Per-row audit entries written by the orphan-repair endpoints. We
// don't go through the audit middleware here because it only knows
// how to log the outer POST request once; we need a discrete row
// per created/flipped entity so an admin can see exactly what the
// click touched. Each row is tagged with the same `runId` in the
// summary so the audit-log page can filter to just that click.
type BackfillAuditRow = {
  entity: "clients" | "jobs" | "schedule" | "leads" | "estimates";
  entityId: number | string | null;
  method: "POST" | "PUT" | "DELETE";
  summary: string;
  changes?: Record<string, unknown> | null;
};

// A quote is "blank" when it has a $0 total AND no line items. Customer-
// submitted request drafts (flagged `_customerRequest` in notes) are never
// treated as blank even when unpriced — they carry the customer's incoming
// request and deleting one would discard a real inquiry.
function isBlankQuote(total: unknown, lineItems: unknown, notes: unknown): boolean {
  const totalNum = parseFloat(String(total ?? "0"));
  if (!Number.isFinite(totalNum) || totalNum !== 0) return false;
  const items = Array.isArray(lineItems) ? lineItems : [];
  if (items.length > 0) return false;
  try {
    const meta = typeof notes === "string" ? JSON.parse(notes) : null;
    if (meta && meta._customerRequest === true) return false;
  } catch {}
  return true;
}

function actorFromRequest(req: Request): {
  actorType: "admin";
  actorId: string | null;
  actorLabel: string;
  actorRole: string;
} {
  const u = req.user;
  const parts: string[] = [];
  if (u?.firstName) parts.push(u.firstName);
  if (u?.lastName) parts.push(u.lastName);
  const actorLabel =
    parts.join(" ").trim() || u?.email || u?.id || "Admin";
  return {
    actorType: "admin",
    actorId: u?.id ?? null,
    actorLabel,
    actorRole: "admin",
  };
}

// Marker text appended to every per-row summary so the audit-log
// page's free-text search filter can isolate the rows produced by a
// single Apply click. Centralized so the API and the toast link can
// agree on the format.
export function backfillRunMarker(runId: string): string {
  return `orphan-repair run ${runId}`;
}

async function writeBackfillAuditRows(
  req: Request,
  companyId: number,
  runId: string,
  rows: BackfillAuditRow[],
): Promise<void> {
  if (rows.length === 0) return;
  const actor = actorFromRequest(req);
  const ip = req.ip ?? null;
  const ua = (req.headers["user-agent"] as string | undefined) ?? null;
  const marker = backfillRunMarker(runId);
  const values = rows.map((r) => ({
    companyId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    actorLabel: actor.actorLabel,
    actorRole: actor.actorRole,
    method: r.method,
    path: req.path,
    entity: r.entity,
    entityId: r.entityId == null ? null : String(r.entityId),
    summary: `${r.summary} [${marker}]`,
    changes: { runId, ...(r.changes ?? {}) } as object,
    statusCode: 200,
    ipAddress: ip,
    userAgent: ua,
  }));
  try {
    await db.insert(auditLogTable).values(values);
  } catch (err) {
    // Audit-log failures must never fail the repair itself.
    console.error("[admin-backfill] audit-log write failed:", err);
  }
}

async function requireAdminPortal(req: Request, res: Response, next: NextFunction) {
  const sid = getSessionId(req);
  if (!sid) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const session = await getSession(sid);
  if (!session?.pinVerified || session?.verifiedPortal !== "admin") {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  next();
}

interface RepairOutcome {
  leadId: number;
  rccNumber: string | null;
  name: string;
  clientId: number | null;
  clientCreated: boolean;
  jobId: number | null;
  jobCreated: boolean;
  scheduleEntryCreated: boolean;
  scheduleEntryId?: number | null;
  estimatesFlipped?: number[];
  leadUpdated?: boolean;
  jobUpdated?: boolean;
  skippedReason?: string;
}

router.post(
  "/admin/backfill-orphan-scheduled-leads",
  requireAdminPortal,
  async (req: Request, res: Response) => {
    const companyId = req.user?.companyId;
    if (!companyId) {
      res.status(401).json({ error: "No company context" });
      return;
    }

    const dryRun = req.query.dryRun === "1" || req.query.dryRun === "true";
    const runId = randomBytes(6).toString("hex");

    try {
      const orphanLeads = await db
        .select()
        .from(leadsTable)
        .where(
          and(
            eq(leadsTable.companyId, companyId),
            inArray(leadsTable.stage, ["scheduled", "completed"]),
          ),
        );

      const outcomes: RepairOutcome[] = [];
      const auditRows: BackfillAuditRow[] = [];

      for (const lead of orphanLeads) {
        const fullName = `${lead.firstName ?? ""} ${lead.lastName ?? ""}`.trim() || "(no name)";

        const outcome: RepairOutcome = {
          leadId: lead.id,
          rccNumber: lead.rccNumber ?? null,
          name: fullName,
          clientId: lead.convertedToClientId ?? null,
          clientCreated: false,
          jobId: null,
          jobCreated: false,
          scheduleEntryCreated: false,
        };

        if (!lead.firstName || !lead.lastName) {
          outcome.skippedReason = "missing first or last name";
          outcomes.push(outcome);
          continue;
        }

        if (dryRun) {
          const existingClientId =
            lead.convertedToClientId ??
            (await findExistingClient(
              lead.firstName,
              lead.lastName,
              lead.phone,
              lead.email,
              companyId,
            ));

          outcome.clientId = existingClientId;
          if (!existingClientId) {
            outcome.clientCreated = true;
          }

          if (existingClientId) {
            const jobStatusFilter =
              lead.stage === "completed"
                ? sql`${jobsTable.status} NOT IN ('cancelled')`
                : sql`${jobsTable.status} NOT IN ('completed', 'cancelled')`;
            const [existingJob] = await db
              .select({ id: jobsTable.id })
              .from(jobsTable)
              .where(
                and(
                  eq(jobsTable.clientId, existingClientId),
                  eq(jobsTable.companyId, companyId),
                  jobStatusFilter,
                ),
              )
              .limit(1);
            outcome.jobId = existingJob?.id ?? null;
            if (!existingJob) outcome.jobCreated = true;
          } else {
            outcome.jobCreated = true;
          }

          const scheduledDate = lead.projectedStartDate;
          if (scheduledDate && lead.stage === "scheduled") {
            const jobTitle = `${lead.projectType || "Project"} - ${lead.firstName} ${lead.lastName}`;
            const [existingEntry] = await db
              .select({ id: scheduleTable.id })
              .from(scheduleTable)
              .where(
                and(
                  eq(scheduleTable.companyId, companyId),
                  eq(scheduleTable.title, jobTitle),
                  eq(scheduleTable.date, scheduledDate),
                ),
              )
              .limit(1);
            if (!existingEntry) outcome.scheduleEntryCreated = true;
          }

          outcomes.push(outcome);
          continue;
        }

        await db.transaction(async (tx) => {
          const [locked] = await tx
            .select()
            .from(leadsTable)
            .where(and(eq(leadsTable.id, lead.id), eq(leadsTable.companyId, companyId)))
            .for("update");
          if (!locked) {
            outcome.skippedReason = "lead disappeared during repair";
            return;
          }

          const jobTitle = `${locked.projectType || "Project"} - ${locked.firstName} ${locked.lastName}`;
          const scheduledDate = locked.projectedStartDate;

          let clientId = locked.convertedToClientId;
          if (!clientId) {
            await acquireClientDedupLock(
              tx,
              companyId,
              locked.firstName,
              locked.lastName,
              locked.phone,
              locked.email,
            );
            clientId = await findExistingClient(
              locked.firstName,
              locked.lastName,
              locked.phone,
              locked.email,
              companyId,
              tx,
            );
          }
          if (!clientId) {
            const portalToken = randomBytes(16).toString("hex");
            const [client] = await tx
              .insert(clientsTable)
              .values({
                firstName: locked.firstName,
                lastName: locked.lastName,
                company: locked.company,
                email: locked.email,
                phone: locked.phone,
                address: locked.address,
                notes: locked.notes,
                status: "active",
                portalToken,
                companyId,
              })
              .returning();
            clientId = client.id;
            outcome.clientCreated = true;
          }
          outcome.clientId = clientId;

          if (clientId !== locked.convertedToClientId) {
            await tx
              .update(leadsTable)
              .set({ convertedToClientId: clientId, updatedAt: new Date() })
              .where(eq(leadsTable.id, locked.id));
            outcome.leadUpdated = true;
          }

          if (clientId) {
            // Per-client advisory lock keyed on (companyId, clientId) so two
            // concurrent backfill calls processing different leads for the
            // same client cannot both miss each other's pending job INSERT
            // and end up creating duplicates.
            const jobLockKey = `backfill:job:${companyId}:${clientId}`;
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${jobLockKey})::bigint)`);

            // For "scheduled" leads, match the live transition logic: prefer
            // an open job (anything not completed/cancelled) and update it
            // in place, only inserting if none exists.
            //
            // For "completed" leads, match against ANY job for this client
            // (including completed ones) so re-running the backfill doesn't
            // keep inserting fresh completed-job duplicates.
            const jobStatusFilter =
              locked.stage === "completed"
                ? sql`${jobsTable.status} NOT IN ('cancelled')`
                : sql`${jobsTable.status} NOT IN ('completed', 'cancelled')`;

            const [existingJob] = await tx
              .select({
                id: jobsTable.id,
                startDate: jobsTable.startDate,
                status: jobsTable.status,
              })
              .from(jobsTable)
              .where(
                and(
                  eq(jobsTable.clientId, clientId),
                  eq(jobsTable.companyId, companyId),
                  jobStatusFilter,
                ),
              )
              .orderBy(desc(jobsTable.createdAt), desc(jobsTable.id))
              .limit(1);

            if (existingJob) {
              outcome.jobId = existingJob.id;
              const updates: Record<string, unknown> = {};
              if (scheduledDate && !existingJob.startDate) {
                updates["startDate"] = scheduledDate;
              }
              // Mirror the live transition: a "scheduled" lead pointing at
              // an open job should also bump that job's status to scheduled.
              // Don't ever downgrade a completed/in-progress job back here.
              if (
                locked.stage === "scheduled" &&
                existingJob.status !== "scheduled" &&
                existingJob.status !== "in_progress" &&
                existingJob.status !== "completed"
              ) {
                updates["status"] = "scheduled";
              }
              if (Object.keys(updates).length > 0) {
                updates["updatedAt"] = new Date();
                await tx.update(jobsTable).set(updates).where(eq(jobsTable.id, existingJob.id));
                outcome.jobUpdated = true;
              }
            } else {
              const estValue = parseFloat(
                locked.estimatedValue?.replace(/[^0-9.]/g, "") || "0",
              );
              const jobDescription =
                [locked.projectType, locked.notes].filter(Boolean).join(" — ") ||
                undefined;
              const [job] = await tx
                .insert(jobsTable)
                .values({
                  title: jobTitle,
                  clientId,
                  jobType: locked.projectType || "concrete",
                  status: locked.stage === "completed" ? "completed" : "scheduled",
                  description: jobDescription,
                  address: locked.address || undefined,
                  startDate: scheduledDate || undefined,
                  totalValue: estValue > 0 ? String(estValue) : undefined,
                  notes: `Backfilled from orphan lead. Lead: ${locked.firstName} ${locked.lastName}`,
                  companyId,
                })
                .returning({ id: jobsTable.id });
              outcome.jobId = job.id;
              outcome.jobCreated = true;
            }

            // Match the live transition: approve estimates for this
            // client. Filter to ones that aren't already approved so the
            // `returning` only surfaces rows whose status was actually
            // flipped — that's what the audit log records.
            const flipped = await tx
              .update(estimatesTable)
              .set({ status: "approved" })
              .where(
                and(
                  eq(estimatesTable.clientId, clientId),
                  sql`${estimatesTable.status} <> 'approved'`,
                ),
              )
              .returning({ id: estimatesTable.id });
            outcome.estimatesFlipped = flipped.map((r) => r.id);
          }

          if (scheduledDate && locked.stage === "scheduled") {
            const [existingEntry] = await tx
              .select({ id: scheduleTable.id })
              .from(scheduleTable)
              .where(
                and(
                  eq(scheduleTable.companyId, companyId),
                  eq(scheduleTable.title, jobTitle),
                  eq(scheduleTable.date, scheduledDate),
                ),
              )
              .limit(1);
            if (!existingEntry) {
              const [entry] = await tx
                .insert(scheduleTable)
                .values({
                  title: jobTitle,
                  date: scheduledDate,
                  notes: `Lead: ${locked.firstName} ${locked.lastName}${locked.company ? ` (${locked.company})` : ""}`,
                  type: "job",
                  companyId,
                })
                .returning({ id: scheduleTable.id });
              outcome.scheduleEntryCreated = true;
              outcome.scheduleEntryId = entry?.id ?? null;
            }
          }
        });

        outcomes.push(outcome);

        if (outcome.clientCreated && outcome.clientId != null) {
          auditRows.push({
            entity: "clients",
            entityId: outcome.clientId,
            method: "POST",
            summary: `Created client ${outcome.clientId} for orphan lead ${outcome.rccNumber ?? `#${outcome.leadId}`} (${outcome.name})`,
          });
        }
        if (outcome.leadUpdated) {
          auditRows.push({
            entity: "leads",
            entityId: outcome.leadId,
            method: "PUT",
            summary: `Linked orphan lead ${outcome.rccNumber ?? `#${outcome.leadId}`} to client ${outcome.clientId}`,
            changes: { convertedToClientId: outcome.clientId },
          });
        }
        if (outcome.jobCreated && outcome.jobId != null) {
          auditRows.push({
            entity: "jobs",
            entityId: outcome.jobId,
            method: "POST",
            summary: `Created job ${outcome.jobId} for orphan lead ${outcome.rccNumber ?? `#${outcome.leadId}`} (${outcome.name})`,
          });
        } else if (outcome.jobUpdated && outcome.jobId != null) {
          auditRows.push({
            entity: "jobs",
            entityId: outcome.jobId,
            method: "PUT",
            summary: `Updated job ${outcome.jobId} from orphan-lead repair for ${outcome.rccNumber ?? `#${outcome.leadId}`}`,
          });
        }
        if (outcome.scheduleEntryCreated && outcome.scheduleEntryId != null) {
          auditRows.push({
            entity: "schedule",
            entityId: outcome.scheduleEntryId,
            method: "POST",
            summary: `Created schedule entry ${outcome.scheduleEntryId} for orphan lead ${outcome.rccNumber ?? `#${outcome.leadId}`}`,
          });
        }
        for (const estId of outcome.estimatesFlipped ?? []) {
          auditRows.push({
            entity: "estimates",
            entityId: estId,
            method: "PUT",
            summary: `Flipped estimate ${estId} to approved from orphan-lead repair for ${outcome.rccNumber ?? `#${outcome.leadId}`}`,
            changes: { status: "approved" },
          });
        }
      }

      if (!dryRun) {
        await writeBackfillAuditRows(req, companyId, runId, auditRows);
      }

      const summary = {
        dryRun,
        scanned: outcomes.length,
        clientsCreated: outcomes.filter((o) => o.clientCreated).length,
        jobsCreated: outcomes.filter((o) => o.jobCreated).length,
        scheduleEntriesCreated: outcomes.filter((o) => o.scheduleEntryCreated).length,
        estimatesFlipped: outcomes.reduce(
          (n, o) => n + (o.estimatesFlipped?.length ?? 0),
          0,
        ),
        skipped: outcomes.filter((o) => o.skippedReason).length,
        runId: dryRun ? null : runId,
        auditRowsWritten: dryRun ? 0 : auditRows.length,
      };

      res.json({ summary, outcomes });
    } catch (err) {
      console.error("[admin-backfill] failed:", err);
      res.status(500).json({ error: "Backfill failed", message: (err as Error).message });
    }
  },
);

// Backfill leads for customer-request drafts that were published via the
// wrong endpoint (PUT /estimates/:id with status="published") before the
// edit-quote.tsx fix landed. Those rows have status="published" and
// `_customerRequest: true` in notes but no matching lead, which makes
// them invisible on /estimates. Re-inserting the lead row (and flipping
// status to "pending") matches the canonical state produced by the
// correct POST /estimates/:id/publish endpoint.
//
// Idempotent: skips estimates that already have a matching lead by
// rcc_number. Safe to re-run.
router.post(
  "/admin/backfill-orphan-customer-request-leads",
  requireAdminPortal,
  async (req: Request, res: Response) => {
    const companyId = req.user?.companyId;
    if (!companyId) {
      res.status(401).json({ error: "No company context" });
      return;
    }

    const dryRun = req.query.dryRun === "1" || req.query.dryRun === "true";
    const runId = randomBytes(6).toString("hex");

    try {
      const candidates = await db
        .select()
        .from(estimatesTable)
        .where(
          and(
            eq(estimatesTable.companyId, companyId),
            eq(estimatesTable.status, "published"),
          ),
        );

      const outcomes: Array<{
        estimateId: number;
        estimateNumber: string;
        leadId: number | null;
        leadCreated: boolean;
        statusFlipped: boolean;
        skippedReason?: string;
      }> = [];
      const auditRows: BackfillAuditRow[] = [];

      for (const est of candidates) {
        let meta: any = {};
        try {
          meta = typeof est.notes === "string" ? JSON.parse(est.notes) : {};
        } catch {}
        if (!meta || meta._customerRequest !== true) continue;

        const outcome = {
          estimateId: est.id,
          estimateNumber: est.estimateNumber,
          leadId: null as number | null,
          leadCreated: false,
          statusFlipped: false,
          skippedReason: undefined as string | undefined,
        };

        const [existingLead] = await db
          .select({ id: leadsTable.id })
          .from(leadsTable)
          .where(
            and(
              eq(leadsTable.rccNumber, est.estimateNumber),
              eq(leadsTable.companyId, companyId),
            ),
          )
          .limit(1);

        if (existingLead) {
          outcome.leadId = existingLead.id;
          outcome.skippedReason = "lead already exists";
          if (!dryRun) {
            const flipped = await db
              .update(estimatesTable)
              .set({ status: "pending", updatedAt: new Date() })
              .where(
                and(
                  eq(estimatesTable.id, est.id),
                  eq(estimatesTable.companyId, companyId),
                  sql`${estimatesTable.status} <> 'pending'`,
                ),
              )
              .returning({ id: estimatesTable.id });
            if (flipped.length > 0) {
              outcome.statusFlipped = true;
              auditRows.push({
                entity: "estimates",
                entityId: est.id,
                method: "PUT",
                summary: `Flipped estimate ${est.estimateNumber} (#${est.id}) from published to pending (lead already existed)`,
                changes: { status: "pending" },
              });
            }
          }
          outcomes.push(outcome);
          continue;
        }

        const [client] = await db
          .select()
          .from(clientsTable)
          .where(
            and(
              eq(clientsTable.id, est.clientId),
              eq(clientsTable.companyId, companyId),
            ),
          );

        const submittedFirstName =
          typeof meta.submittedFirstName === "string" && meta.submittedFirstName
            ? meta.submittedFirstName
            : client?.firstName ?? "";
        const submittedLastName =
          typeof meta.submittedLastName === "string" && meta.submittedLastName
            ? meta.submittedLastName
            : client?.lastName ?? "";
        const submittedEmail =
          typeof meta.submittedEmail === "string" && meta.submittedEmail
            ? meta.submittedEmail
            : client?.email ?? "";
        const submittedPhone =
          typeof meta.submittedPhone === "string" && meta.submittedPhone
            ? meta.submittedPhone
            : client?.phone ?? "";
        const submittedAddress =
          typeof meta.submittedAddress === "string" && meta.submittedAddress
            ? meta.submittedAddress
            : client?.address ?? "";

        if (!submittedFirstName || !submittedLastName) {
          outcome.skippedReason = "missing first or last name on draft and client";
          outcomes.push(outcome);
          continue;
        }

        // An intentional lead deletion outranks this repair — never
        // recreate a lead whose identity matches a deletion tombstone.
        const tombstoned = await hasLeadDeletionTombstone(companyId, {
          rccNumber: est.estimateNumber,
          clientId: client?.id ?? null,
          email: submittedEmail,
          phone: submittedPhone,
        });
        if (tombstoned) {
          outcome.skippedReason = "lead was intentionally deleted (tombstoned)";
          outcomes.push(outcome);
          continue;
        }

        if (dryRun) {
          outcome.leadCreated = true;
          outcome.statusFlipped = true;
          outcomes.push(outcome);
          continue;
        }

        const autoRemoveAt = new Date();
        autoRemoveAt.setDate(autoRemoveAt.getDate() + 30);

        const [lead] = await db
          .insert(leadsTable)
          .values({
            firstName: submittedFirstName,
            lastName: submittedLastName,
            email: submittedEmail,
            phone: submittedPhone,
            address: submittedAddress,
            source: "Customer Request",
            stage: "new",
            projectType: meta.projectType || "General",
            estimatedValue: String(est.total || "0"),
            notes: meta.description || meta.scopeOfWork || "",
            rccNumber: est.estimateNumber,
            autoRemoveAt,
            convertedToClientId: client?.id ?? null,
            companyId,
          })
          .returning({ id: leadsTable.id });
        outcome.leadId = lead.id;
        outcome.leadCreated = true;

        await db
          .update(estimatesTable)
          .set({ status: "pending", updatedAt: new Date() })
          .where(
            and(
              eq(estimatesTable.id, est.id),
              eq(estimatesTable.companyId, companyId),
            ),
          );
        outcome.statusFlipped = true;

        auditRows.push({
          entity: "leads",
          entityId: lead.id,
          method: "POST",
          summary: `Re-created orphan customer-request lead ${est.estimateNumber} (#${lead.id}) for ${submittedFirstName} ${submittedLastName}`,
        });
        auditRows.push({
          entity: "estimates",
          entityId: est.id,
          method: "PUT",
          summary: `Flipped estimate ${est.estimateNumber} (#${est.id}) from published to pending`,
          changes: { status: "pending" },
        });

        outcomes.push(outcome);
      }

      if (!dryRun) {
        await writeBackfillAuditRows(req, companyId, runId, auditRows);
      }

      const summary = {
        dryRun,
        scanned: outcomes.length,
        leadsCreated: outcomes.filter((o) => o.leadCreated).length,
        statusFlipped: outcomes.filter((o) => o.statusFlipped).length,
        skipped: outcomes.filter((o) => o.skippedReason).length,
        runId: dryRun ? null : runId,
        auditRowsWritten: dryRun ? 0 : auditRows.length,
      };

      res.json({ summary, outcomes });
    } catch (err) {
      console.error("[admin-backfill] orphan customer-request leads failed:", err);
      res
        .status(500)
        .json({ error: "Backfill failed", message: (err as Error).message });
    }
  },
);

// ---------------------------------------------------------------------------
// Repair "new"-stage leads that were never linked to their published quote.
//
// Some leads sit in "New Leads" with no rcc_number and no
// converted_to_client_id even though the customer already has a published
// quote (the quote was built as a fresh client/estimate instead of from the
// lead). Because the lead isn't linked, its card shows no RCC number, no
// value, and no "View Quote" button, and the quote-signed auto-advance can't
// move it to "Scheduled".
//
// This scans each active "new" lead missing its link, matches it to a client
// by normalized email or phone, and — when that client has exactly one
// published quote — links the lead (sets converted_to_client_id, rcc_number,
// estimated_value). Customers with more than one published quote are skipped
// and reported so a human can pick the right one.
//
// Idempotent: a lead that already has both converted_to_client_id and a
// non-empty rcc_number is not a candidate, so re-running is a safe no-op.
router.post(
  "/admin/backfill-unlinked-new-leads",
  requireAdminPortal,
  async (req: Request, res: Response) => {
    const companyId = req.user?.companyId;
    if (!companyId) {
      res.status(401).json({ error: "No company context" });
      return;
    }

    const dryRun = req.query.dryRun === "1" || req.query.dryRun === "true";
    const runId = randomBytes(6).toString("hex");

    try {
      const candidates = await db
        .select()
        .from(leadsTable)
        .where(
          and(
            eq(leadsTable.companyId, companyId),
            eq(leadsTable.stage, "new"),
            isNull(leadsTable.supersededByLeadId),
            or(
              isNull(leadsTable.convertedToClientId),
              isNull(leadsTable.rccNumber),
              eq(leadsTable.rccNumber, ""),
            ),
          ),
        );

      const outcomes: Array<{
        leadId: number;
        name: string;
        clientId: number | null;
        estimateId: number | null;
        estimateNumber: string | null;
        linked: boolean;
        skippedReason?: string;
      }> = [];
      const auditRows: BackfillAuditRow[] = [];

      for (const lead of candidates) {
        const outcome = {
          leadId: lead.id,
          name: `${lead.firstName} ${lead.lastName}`.trim(),
          clientId: null as number | null,
          estimateId: null as number | null,
          estimateNumber: null as string | null,
          linked: false,
          skippedReason: undefined as string | undefined,
        };

        const email = (lead.email || "").trim().toLowerCase();
        const phone10 = (lead.phone || "").replace(/[^0-9]/g, "").slice(-10);
        const matchConds = [];
        if (email) {
          matchConds.push(sql`lower(trim(${clientsTable.email})) = ${email}`);
        }
        if (phone10.length === 10) {
          matchConds.push(
            sql`right(regexp_replace(${clientsTable.phone}, '[^0-9]', '', 'g'), 10) = ${phone10}`,
          );
        }

        if (matchConds.length === 0) {
          outcome.skippedReason = "lead has no email or phone to match";
          outcomes.push(outcome);
          continue;
        }

        const matchingClients = await db
          .select({ id: clientsTable.id })
          .from(clientsTable)
          .where(and(eq(clientsTable.companyId, companyId), or(...matchConds)));
        const clientIds = matchingClients.map((c) => c.id);

        if (clientIds.length === 0) {
          outcome.skippedReason = "no matching client found";
          outcomes.push(outcome);
          continue;
        }

        const publishedQuotes = await db
          .select()
          .from(estimatesTable)
          .where(
            and(
              eq(estimatesTable.companyId, companyId),
              eq(estimatesTable.status, "published"),
              inArray(estimatesTable.clientId, clientIds),
            ),
          );

        if (publishedQuotes.length === 0) {
          outcome.skippedReason = "no published quote for this customer";
          outcomes.push(outcome);
          continue;
        }
        if (publishedQuotes.length > 1) {
          outcome.skippedReason = `customer has ${publishedQuotes.length} published quotes — link manually`;
          outcomes.push(outcome);
          continue;
        }

        const quote = publishedQuotes[0];
        outcome.clientId = quote.clientId;
        outcome.estimateId = quote.id;
        outcome.estimateNumber = quote.estimateNumber;

        if (dryRun) {
          outcome.linked = true;
          outcomes.push(outcome);
          continue;
        }

        await db
          .update(leadsTable)
          .set({
            convertedToClientId: quote.clientId,
            rccNumber: quote.estimateNumber,
            estimatedValue: String(quote.total ?? "0"),
            updatedAt: new Date(),
          })
          .where(
            and(eq(leadsTable.id, lead.id), eq(leadsTable.companyId, companyId)),
          );
        outcome.linked = true;

        auditRows.push({
          entity: "leads",
          entityId: lead.id,
          method: "PUT",
          summary: `Linked unlinked new lead ${outcome.name} (#${lead.id}) to quote ${quote.estimateNumber} (#${quote.id})`,
          changes: {
            convertedToClientId: quote.clientId,
            rccNumber: quote.estimateNumber,
            estimatedValue: String(quote.total ?? "0"),
          },
        });

        outcomes.push(outcome);
      }

      if (!dryRun) {
        await writeBackfillAuditRows(req, companyId, runId, auditRows);
      }

      const summary = {
        dryRun,
        scanned: outcomes.length,
        leadsLinked: outcomes.filter((o) => o.linked).length,
        skipped: outcomes.filter((o) => o.skippedReason).length,
        runId: dryRun ? null : runId,
        auditRowsWritten: dryRun ? 0 : auditRows.length,
      };

      res.json({ summary, outcomes });
    } catch (err) {
      console.error("[admin-backfill] unlinked new leads failed:", err);
      res
        .status(500)
        .json({ error: "Backfill failed", message: (err as Error).message });
    }
  },
);

// ---------------------------------------------------------------------------
// Explicit recovery for non-draft estimates whose original lead row is gone.
// Preview is read-only. Apply accepts only estimate IDs the admin selected,
// then re-evaluates every candidate under an advisory lock before inserting.
// Existing active, archived, and superseded leads all participate in matching.
type MissingLeadRecoveryCandidate = {
  estimateId: number;
  estimateNumber: string;
  clientId: number;
  clientName: string;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string | null;
  title: string;
  total: string;
  status: string;
  createdAt: Date | null;
  safe: boolean;
  reason: string;
  matchingLeadIds: number[];
};

const RecoverMissingLeadsBody = z.object({
  estimateIds: z.array(z.number().int().positive()).min(1).max(100),
}).strict();

function normalizedEmail(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

function normalizedPhone(value: unknown): string {
  return String(value ?? "").replace(/[^0-9]/g, "").slice(-10);
}

function contactMatches(
  ref: { email?: string | null; phone?: string | null },
  lead: { email?: string | null; phone?: string | null },
): boolean {
  const refEmail = normalizedEmail(ref.email);
  const leadEmail = normalizedEmail(lead.email);
  if (refEmail && leadEmail && refEmail === leadEmail) return true;

  const refPhone = normalizedPhone(ref.phone);
  const leadPhone = normalizedPhone(lead.phone);
  const emailsConflict = Boolean(refEmail && leadEmail && refEmail !== leadEmail);
  return refPhone.length === 10 && leadPhone === refPhone && !emailsConflict;
}

async function findMissingLeadRecoveryCandidates(
  companyId: number,
  estimateIds?: number[],
  executor: DbOrTx = db,
): Promise<MissingLeadRecoveryCandidate[]> {
  const estimates = await executor
    .select({
      estimateId: estimatesTable.id,
      estimateNumber: estimatesTable.estimateNumber,
      clientId: estimatesTable.clientId,
      title: estimatesTable.title,
      total: estimatesTable.total,
      status: estimatesTable.status,
      createdAt: estimatesTable.createdAt,
      firstName: clientsTable.firstName,
      lastName: clientsTable.lastName,
      email: clientsTable.email,
      phone: clientsTable.phone,
    })
    .from(estimatesTable)
    .innerJoin(clientsTable, eq(clientsTable.id, estimatesTable.clientId))
    .where(
      and(
        eq(estimatesTable.companyId, companyId),
        sql`${estimatesTable.status} <> 'draft'`,
        ...(estimateIds?.length ? [inArray(estimatesTable.id, estimateIds)] : []),
      ),
    )
    .orderBy(desc(estimatesTable.createdAt));

  const allLeads = await executor
    .select({
      id: leadsTable.id,
      rccNumber: leadsTable.rccNumber,
      email: leadsTable.email,
      phone: leadsTable.phone,
    })
    .from(leadsTable)
    .where(eq(leadsTable.companyId, companyId));

  const candidates: MissingLeadRecoveryCandidate[] = [];
  for (const estimate of estimates) {
    const rccMatches = allLeads.filter(
      (lead) =>
        normalizedEmail(lead.rccNumber) !== "" &&
        normalizedEmail(lead.rccNumber) === normalizedEmail(estimate.estimateNumber),
    );
    if (rccMatches.length > 0) continue;

    const contactLeadIds = allLeads
      .filter((lead) => contactMatches(estimate, lead))
      .map((lead) => lead.id);
    const tombstoned = await hasLeadDeletionTombstone(companyId, {
      rccNumber: estimate.estimateNumber,
      clientId: estimate.clientId,
      email: estimate.email,
      phone: estimate.phone,
    }, executor);

    let safe = false;
    let reason: string;
    if (tombstoned) {
      reason = "Not recoverable: this lead was intentionally deleted.";
    } else if (contactLeadIds.length > 0) {
      reason = `Ambiguous: ${contactLeadIds.length} existing lead${contactLeadIds.length === 1 ? "" : "s"} match by email or full phone number.`;
    } else if (!normalizedEmail(estimate.email) && normalizedPhone(estimate.phone).length !== 10) {
      reason = "Ambiguous: no strong email or full 10-digit phone match is available.";
    } else {
      safe = true;
      reason = "Safe: RCC number is missing from all leads and no existing lead matches the email or full phone number.";
    }

    candidates.push({
      estimateId: estimate.estimateId,
      estimateNumber: estimate.estimateNumber,
      clientId: estimate.clientId,
      clientName: `${estimate.firstName ?? ""} ${estimate.lastName ?? ""}`.trim() || "(no name)",
      firstName: estimate.firstName || "Unknown",
      lastName: estimate.lastName || "Customer",
      email: estimate.email ?? null,
      phone: estimate.phone ?? null,
      title: estimate.title,
      total: String(estimate.total ?? "0"),
      status: estimate.status,
      createdAt: estimate.createdAt ?? null,
      safe,
      reason,
      matchingLeadIds: contactLeadIds,
    });
  }
  return candidates;
}

router.get(
  "/admin/missing-new-lead-recovery",
  requireAdminPortal,
  async (req: Request, res: Response): Promise<void> => {
    const companyId = req.user?.companyId;
    if (!companyId) {
      res.status(401).json({ error: "No company context" });
      return;
    }
    try {
      const candidates = await findMissingLeadRecoveryCandidates(companyId);
      res.json({
        summary: {
          scanned: candidates.length,
          safe: candidates.filter((candidate) => candidate.safe).length,
          ambiguous: candidates.filter((candidate) => !candidate.safe).length,
        },
        candidates,
      });
    } catch (err) {
      console.error("[admin-backfill] missing lead recovery preview failed:", err);
      res.status(500).json({ error: "Recovery preview failed" });
    }
  },
);

router.post(
  "/admin/missing-new-lead-recovery",
  requireAdminPortal,
  async (req: Request, res: Response): Promise<void> => {
    const companyId = req.user?.companyId;
    if (!companyId) {
      res.status(401).json({ error: "No company context" });
      return;
    }
    const parsed = RecoverMissingLeadsBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.message });
      return;
    }

    const runId = randomBytes(6).toString("hex");
    try {
      const result = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${companyId}, 628)`);
        const freshCandidates = await findMissingLeadRecoveryCandidates(companyId, parsed.data.estimateIds, tx);
        const byId = new Map(freshCandidates.map((candidate) => [candidate.estimateId, candidate]));
        const rows: Array<{ estimateId: number; leadId: number | null; created: boolean; reason: string }> = [];
        const recoveredThisRequest: MissingLeadRecoveryCandidate[] = [];
        const auditRows: BackfillAuditRow[] = [];

        for (const estimateId of parsed.data.estimateIds) {
          const candidate = byId.get(estimateId);
          if (!candidate) {
            rows.push({ estimateId, leadId: null, created: false, reason: "Skipped: a lead now exists or the quote is no longer eligible." });
            continue;
          }
          if (!candidate.safe) {
            rows.push({ estimateId, leadId: null, created: false, reason: candidate.reason });
            continue;
          }
          const duplicatesEarlierSelection = recoveredThisRequest.some(
            (recovered) =>
              recovered.clientId === candidate.clientId ||
              contactMatches(recovered, candidate),
          );
          if (duplicatesEarlierSelection) {
            rows.push({
              estimateId,
              leadId: null,
              created: false,
              reason: "Skipped: another selected quote for this customer was already recovered.",
            });
            continue;
          }
          const [created] = await tx
            .insert(leadsTable)
            .values({
              companyId,
              firstName: candidate.firstName,
              lastName: candidate.lastName,
              email: candidate.email,
              phone: candidate.phone,
              source: "Recovered Quote",
              stage: "new",
              projectType: candidate.title || "General",
              estimatedValue: candidate.total,
              convertedToClientId: candidate.clientId,
              rccNumber: candidate.estimateNumber,
              notes: `Recovered from quote ${candidate.estimateNumber} after admin review.`,
              idempotencyKey: `missing-lead-recovery:${candidate.estimateId}`,
            })
            .onConflictDoNothing()
            .returning({ id: leadsTable.id });
          rows.push({
            estimateId,
            leadId: created?.id ?? null,
            created: Boolean(created),
            reason: created ? "Recovered as a New Lead." : "Skipped: this quote was already recovered.",
          });
          if (created) {
            recoveredThisRequest.push(candidate);
            auditRows.push({
              entity: "leads",
              entityId: created.id,
              method: "POST",
              summary: `Recovered missing New Lead from estimate #${candidate.estimateId}`,
              changes: { estimateId: candidate.estimateId, recoveryType: "missing_new_lead" },
            });
          }
        }
        if (auditRows.length > 0) {
          const actor = actorFromRequest(req);
          const marker = backfillRunMarker(runId);
          await tx.insert(auditLogTable).values(auditRows.map((row) => ({
            companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            actorLabel: actor.actorLabel,
            actorRole: actor.actorRole,
            method: row.method,
            path: req.path,
            entity: row.entity,
            entityId: row.entityId == null ? null : String(row.entityId),
            summary: `${row.summary} [${marker}]`,
            changes: { runId, ...(row.changes ?? {}) } as object,
            statusCode: 200,
            ipAddress: req.ip ?? null,
            userAgent: (req.headers["user-agent"] as string | undefined) ?? null,
          })));
        }
        return { outcomes: rows, auditRowsWritten: auditRows.length };
      });

      res.json({
        summary: {
          requested: parsed.data.estimateIds.length,
          created: result.outcomes.filter((outcome) => outcome.created).length,
          skipped: result.outcomes.filter((outcome) => !outcome.created).length,
          runId,
          auditRowsWritten: result.auditRowsWritten,
        },
        outcomes: result.outcomes,
      });
    } catch (err) {
      console.error("[admin-backfill] missing lead recovery apply failed:", err);
      res.status(500).json({ error: "Recovery failed" });
    }
  },
);

// ---------------------------------------------------------------------------
// List blank quotes ($0 total + no line items) so an admin can review and
// choose which to delete. Read-only — never writes. Customer-request drafts
// are excluded (see isBlankQuote).
router.post(
  "/admin/find-blank-quotes",
  requireAdminPortal,
  async (req: Request, res: Response) => {
    const companyId = req.user?.companyId;
    if (!companyId) {
      res.status(401).json({ error: "No company context" });
      return;
    }

    try {
      const rows = await db
        .select({
          id: estimatesTable.id,
          estimateNumber: estimatesTable.estimateNumber,
          clientId: estimatesTable.clientId,
          status: estimatesTable.status,
          total: estimatesTable.total,
          lineItems: estimatesTable.lineItems,
          notes: estimatesTable.notes,
          createdAt: estimatesTable.createdAt,
          clientFirstName: clientsTable.firstName,
          clientLastName: clientsTable.lastName,
        })
        .from(estimatesTable)
        .leftJoin(clientsTable, eq(estimatesTable.clientId, clientsTable.id))
        .where(
          and(
            eq(estimatesTable.companyId, companyId),
            inArray(estimatesTable.status, ["draft", "published"]),
          ),
        );

      const candidates = rows
        .filter((r) => isBlankQuote(r.total, r.lineItems, r.notes))
        .map((r) => ({
          estimateId: r.id,
          estimateNumber: r.estimateNumber,
          clientId: r.clientId,
          clientName:
            `${r.clientFirstName ?? ""} ${r.clientLastName ?? ""}`.trim() || "—",
          status: r.status,
          total: String(r.total ?? "0"),
          createdAt: r.createdAt,
        }));

      res.json({
        summary: { scanned: rows.length, blank: candidates.length },
        candidates,
      });
    } catch (err) {
      console.error("[admin-backfill] find blank quotes failed:", err);
      res
        .status(500)
        .json({ error: "Find blank quotes failed", message: (err as Error).message });
    }
  },
);

// ---------------------------------------------------------------------------
// Delete the admin-selected blank quotes. Every id is re-verified to still
// be blank before deletion (so a stale selection can never remove a real
// quote), linked-invoice references are nulled first (mirroring the regular
// DELETE /estimates/:id path), and each deletion is audited.
router.post(
  "/admin/delete-blank-quotes",
  requireAdminPortal,
  async (req: Request, res: Response) => {
    const companyId = req.user?.companyId;
    if (!companyId) {
      res.status(401).json({ error: "No company context" });
      return;
    }

    const body = req.body as { estimateIds?: unknown };
    const ids = Array.isArray(body?.estimateIds)
      ? Array.from(
          new Set(
            body.estimateIds.filter(
              (n): n is number => typeof n === "number" && Number.isInteger(n),
            ),
          ),
        )
      : [];

    if (ids.length === 0) {
      res.status(400).json({ error: "No estimate ids provided" });
      return;
    }

    const runId = randomBytes(6).toString("hex");

    try {
      const rows = await db
        .select()
        .from(estimatesTable)
        .where(
          and(
            eq(estimatesTable.companyId, companyId),
            inArray(estimatesTable.id, ids),
          ),
        );
      const byId = new Map(rows.map((r) => [r.id, r]));

      const outcomes: Array<{
        estimateId: number;
        estimateNumber: string | null;
        deleted: boolean;
        skippedReason?: string;
      }> = [];
      const auditRows: BackfillAuditRow[] = [];

      for (const id of ids) {
        const est = byId.get(id);
        if (!est) {
          outcomes.push({
            estimateId: id,
            estimateNumber: null,
            deleted: false,
            skippedReason: "not found",
          });
          continue;
        }
        if (est.status !== "draft" && est.status !== "published") {
          outcomes.push({
            estimateId: id,
            estimateNumber: est.estimateNumber,
            deleted: false,
            skippedReason: `status "${est.status}" is out of scope — skipped for safety`,
          });
          continue;
        }
        if (!isBlankQuote(est.total, est.lineItems, est.notes)) {
          outcomes.push({
            estimateId: id,
            estimateNumber: est.estimateNumber,
            deleted: false,
            skippedReason: "not a blank quote — skipped for safety",
          });
          continue;
        }

        // Unlink invoices and delete the quote atomically so a failure
        // can never leave a quote alive with its invoice linkage silently
        // severed (this is a destructive maintenance endpoint).
        await db.transaction(async (tx) => {
          await tx
            .update(invoicesTable)
            .set({ estimateId: null })
            .where(
              and(
                eq(invoicesTable.estimateId, id),
                eq(invoicesTable.companyId, companyId),
              ),
            );
          await tx
            .delete(estimatesTable)
            .where(
              and(eq(estimatesTable.id, id), eq(estimatesTable.companyId, companyId)),
            );
        });

        outcomes.push({
          estimateId: id,
          estimateNumber: est.estimateNumber,
          deleted: true,
        });
        auditRows.push({
          entity: "estimates",
          entityId: id,
          method: "DELETE",
          summary: `Deleted blank quote ${est.estimateNumber} (#${id}) ($0, no line items)`,
        });
      }

      if (auditRows.length > 0) {
        await writeBackfillAuditRows(req, companyId, runId, auditRows);
      }

      const summary = {
        requested: ids.length,
        deleted: outcomes.filter((o) => o.deleted).length,
        skipped: outcomes.filter((o) => o.skippedReason).length,
        runId,
        auditRowsWritten: auditRows.length,
      };

      res.json({ summary, outcomes });
    } catch (err) {
      console.error("[admin-backfill] delete blank quotes failed:", err);
      res
        .status(500)
        .json({ error: "Delete blank quotes failed", message: (err as Error).message });
    }
  },
);

// ---------------------------------------------------------------------------
// Repair quotes that were signed *in the app* (View Quote signature pad)
// before the in-app save path advanced the lead. Those estimates carry a
// `clientSignature` in their quote-data notes but their linked lead is still
// stuck in "New Leads", invisible on Scheduled Leads.
//
// This scans every estimate whose notes contain a client signature and runs
// the SAME matching the live signing flows use (advanceSignedLead): the
// rcc-number / client-id / email-phone tiers, the ">1 fallback match is
// ambiguous → skip + notify" guard, and the "only `new` leads are touched"
// rule (so already-scheduled/completed leads are left alone).
//
// Idempotent: a lead that already moved past "new" matches nothing, so
// re-running is a safe no-op.
router.post(
  "/admin/backfill-inapp-signed-stuck-leads",
  requireAdminPortal,
  async (req: Request, res: Response) => {
    const companyId = req.user?.companyId;
    if (!companyId) {
      res.status(401).json({ error: "No company context" });
      return;
    }

    const dryRun = req.query.dryRun === "1" || req.query.dryRun === "true";
    const runId = randomBytes(6).toString("hex");

    try {
      // Narrow with a cheap LIKE, then confirm by parsing the JSON so a note
      // that merely mentions the word can't slip through.
      const candidates = await db
        .select({
          id: estimatesTable.id,
          estimateNumber: estimatesTable.estimateNumber,
          clientId: estimatesTable.clientId,
          notes: estimatesTable.notes,
        })
        .from(estimatesTable)
        .where(
          and(
            eq(estimatesTable.companyId, companyId),
            sql`${estimatesTable.notes} LIKE '%"clientSignature"%'`,
          ),
        );

      interface SignedRepairOutcome {
        estimateId: number;
        estimateNumber: string | null;
        clientId: number | null;
        tier: string | null;
        movedLeadIds: number[];
        movedCount: number;
        ambiguous: boolean;
        ambiguousCount: number;
      }
      const outcomes: SignedRepairOutcome[] = [];
      const auditRows: BackfillAuditRow[] = [];
      let scanned = 0;

      for (const est of candidates) {
        // Confirm the quote really carries a non-empty client signature.
        let hasClientSig = false;
        try {
          const meta =
            typeof est.notes === "string" ? JSON.parse(est.notes) : null;
          hasClientSig =
            !!meta &&
            typeof meta.clientSignature === "string" &&
            meta.clientSignature.length > 0;
        } catch {}
        if (!hasClientSig) continue;
        scanned += 1;

        const estimateRef = {
          id: est.id,
          companyId,
          estimateNumber: est.estimateNumber,
          clientId: est.clientId,
        };

        // Contact info for the email/phone fallback tier.
        let client: { email: string | null; phone: string | null } | null = null;
        if (est.clientId) {
          const [c] = await db
            .select({ email: clientsTable.email, phone: clientsTable.phone })
            .from(clientsTable)
            .where(
              and(
                eq(clientsTable.id, est.clientId),
                eq(clientsTable.companyId, companyId),
              ),
            );
          client = c ?? null;
        }

        if (dryRun) {
          const match = await findSignedLeadMatch(estimateRef, client, db);
          if (match.moveLeadIds.length === 0 && !match.ambiguous) continue;
          outcomes.push({
            estimateId: est.id,
            estimateNumber: est.estimateNumber,
            clientId: est.clientId,
            tier: match.tier,
            movedLeadIds: match.moveLeadIds,
            movedCount: match.moveLeadIds.length,
            ambiguous: match.ambiguous,
            ambiguousCount: match.candidateCount,
          });
          continue;
        }

        const result = await advanceSignedLead(estimateRef, client, db);
        if (result.movedCount === 0 && !result.ambiguous) continue;

        outcomes.push({
          estimateId: est.id,
          estimateNumber: est.estimateNumber,
          clientId: est.clientId,
          tier: result.matchedTier,
          movedLeadIds: result.movedLeadIds,
          movedCount: result.movedCount,
          ambiguous: result.ambiguous,
          ambiguousCount: result.ambiguousCount,
        });

        for (const leadId of result.movedLeadIds) {
          auditRows.push({
            entity: "leads",
            entityId: leadId,
            method: "PUT",
            summary: `Advanced in-app-signed lead #${leadId} to scheduled from quote ${est.estimateNumber ?? `#${est.id}`}`,
            changes: { stage: "scheduled" },
          });
        }
      }

      if (!dryRun) {
        await writeBackfillAuditRows(req, companyId, runId, auditRows);
      }

      const summary = {
        dryRun,
        scanned,
        leadsMoved: outcomes.reduce((n, o) => n + o.movedCount, 0),
        ambiguous: outcomes.filter((o) => o.ambiguous).length,
        runId: dryRun ? null : runId,
        auditRowsWritten: dryRun ? 0 : auditRows.length,
      };

      res.json({ summary, outcomes });
    } catch (err) {
      console.error("[admin-backfill] in-app signed stuck leads failed:", err);
      res
        .status(500)
        .json({ error: "Backfill failed", message: (err as Error).message });
    }
  },
);

export default router;
