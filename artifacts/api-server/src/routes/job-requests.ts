import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import {
  db,
  jobRequestsTable,
  jobsTable,
  workersTable,
  leadsTable,
  leadAssignmentsTable,
} from "@workspace/db";
import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import {
  AcceptJobRequestParams,
  AcceptJobRequestResponse,
  DenyJobRequestParams,
  DenyJobRequestResponse,
  ListJobRequestsResponse,
} from "@workspace/api-zod";
import { lockClientLeadsForAssignment, setLeadAssignments } from "./leads";
import { paramString } from "../lib/requireString";

const router: IRouter = Router();
const OPEN_JOB_STATUSES = ["pending", "scheduled", "active", "in_progress"] as const;

function requireOfficeAdmin(req: Request, res: Response, next: NextFunction) {
  if (
    !req.user
    || req.user.isWorkerToken
    || String(req.user.id ?? "").startsWith("worker:")
  ) {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  next();
}

router.use("/job-requests", requireOfficeAdmin);

function numberOrNull(value: string | number | null): number | null {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

router.get("/job-requests", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) {
      res.status(403).json({ error: "Admin access required" });
      return;
    }

    const rows = await db
      .select({
        id: jobRequestsTable.id,
        jobId: jobRequestsTable.jobId,
        jobTitle: jobsTable.title,
        workerId: jobRequestsTable.workerId,
        workerName: workersTable.name,
        pricingChoice: jobRequestsTable.pricingChoice,
        ownBidAmount: jobRequestsTable.ownBidAmount,
        status: jobRequestsTable.status,
        decidedAt: jobRequestsTable.decidedAt,
        createdAt: jobRequestsTable.createdAt,
        city: jobsTable.city,
        state: jobsTable.state,
        startDate: jobsTable.startDate,
      })
      .from(jobRequestsTable)
      .innerJoin(
        jobsTable,
        and(
          eq(jobsTable.id, jobRequestsTable.jobId),
          eq(jobsTable.companyId, jobRequestsTable.companyId),
        ),
      )
      .innerJoin(
        workersTable,
        and(
          eq(workersTable.id, jobRequestsTable.workerId),
          eq(workersTable.companyId, jobRequestsTable.companyId),
        ),
      )
      .where(eq(jobRequestsTable.companyId, companyId))
      .orderBy(
        asc(sql`CASE WHEN ${jobRequestsTable.status} = 'pending' THEN 0 ELSE 1 END`),
        desc(jobRequestsTable.createdAt),
      );

    res.json(ListJobRequestsResponse.parse(rows.map((row) => ({
      ...row,
      ownBidAmount: numberOrNull(row.ownBidAmount),
    }))));
  } catch (_err: unknown) {
    res.status(500).json({ error: "Failed to fetch job requests" });
  }
});

router.post("/job-requests/:requestId/accept", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) {
      res.status(403).json({ error: "Admin access required" });
      return;
    }
    const parsed = AcceptJobRequestParams.safeParse({
      requestId: paramString(req.params.requestId),
    });
    if (!parsed.success || !Number.isInteger(parsed.data.requestId) || parsed.data.requestId <= 0) {
      res.status(404).json({ error: "Job request not found" });
      return;
    }

    const result = await db.transaction(async (tx) => {
      const [knownRequest] = await tx
        .select({
          id: jobRequestsTable.id,
          jobId: jobRequestsTable.jobId,
          workerId: jobRequestsTable.workerId,
        })
        .from(jobRequestsTable)
        .where(and(
          eq(jobRequestsTable.id, parsed.data.requestId),
          eq(jobRequestsTable.companyId, companyId),
        ));
      if (!knownRequest) return { kind: "not_found" as const };

      // Every acceptance for this job serializes on this lock. The second
      // transaction waits, then observes the assignment made by the first.
      const [job] = await tx
        .select({
          id: jobsTable.id,
          clientId: jobsTable.clientId,
          companyId: jobsTable.companyId,
          status: jobsTable.status,
          archivedAt: jobsTable.archivedAt,
        })
        .from(jobsTable)
        .where(and(
          eq(jobsTable.id, knownRequest.jobId),
          eq(jobsTable.companyId, companyId),
        ))
        .for("update");
      if (
        !job
        || job.archivedAt != null
        || !OPEN_JOB_STATUSES.includes(job.status as (typeof OPEN_JOB_STATUSES)[number])
      ) {
        return { kind: "unavailable" as const };
      }

      // Lock the request only after the shared job lock. Keeping this lock
      // order consistent avoids deadlocks when two different requests for
      // the same job are accepted concurrently and the winner closes the
      // loser's row.
      const [pendingRequest] = await tx
        .select({
          id: jobRequestsTable.id,
          jobId: jobRequestsTable.jobId,
          workerId: jobRequestsTable.workerId,
          status: jobRequestsTable.status,
        })
        .from(jobRequestsTable)
        .where(and(
          eq(jobRequestsTable.id, knownRequest.id),
          eq(jobRequestsTable.companyId, companyId),
        ))
        .for("update");
      if (!pendingRequest) return { kind: "not_found" as const };
      if (pendingRequest.status !== "pending") return { kind: "not_pending" as const };

      const [worker] = await tx
        .select({ id: workersTable.id })
        .from(workersTable)
        .where(and(
          eq(workersTable.id, pendingRequest.workerId),
          eq(workersTable.companyId, companyId),
          eq(workersTable.status, "active"),
        ));
      if (!worker) return { kind: "inactive_worker" as const };

      // The regular admin assignment route locks the target lead before
      // rewriting its assignments. Lock every active lead associated with
      // this job's client before rechecking the open-job condition so a
      // concurrent manual assignment cannot slip between the check and write.
      await lockClientLeadsForAssignment(tx, companyId, job.clientId);

      const [existingAssignment] = await tx
        .select({ id: leadAssignmentsTable.id })
        .from(leadAssignmentsTable)
        .innerJoin(
          leadsTable,
          and(
            eq(leadsTable.id, leadAssignmentsTable.leadId),
            eq(leadsTable.companyId, leadAssignmentsTable.companyId),
          ),
        )
        .where(and(
          eq(leadAssignmentsTable.companyId, companyId),
          eq(leadsTable.convertedToClientId, job.clientId),
          isNull(leadsTable.supersededByLeadId),
          isNull(leadsTable.archivedAt),
        ));
      if (existingAssignment) return { kind: "unavailable" as const };

      const [lead] = await tx
        .select({ id: leadsTable.id })
        .from(leadsTable)
        .where(and(
          eq(leadsTable.companyId, companyId),
          eq(leadsTable.convertedToClientId, job.clientId),
          inArray(leadsTable.stage, ["rtp", "scheduled"]),
          isNull(leadsTable.supersededByLeadId),
          isNull(leadsTable.archivedAt),
        ))
        .orderBy(desc(leadsTable.updatedAt))
        .limit(1)
        .for("update");
      if (!lead) return { kind: "unavailable" as const };

      await setLeadAssignments(tx, companyId, lead.id, [worker.id], worker.id);

      // A winning acceptance removes the job from the marketplace through
      // the new assignment and resolves every competing pending request.
      const decisionTime = new Date();
      await tx
        .update(jobRequestsTable)
        .set({
          status: "accepted",
          decidedAt: decisionTime,
          updatedAt: decisionTime,
        })
        .where(and(
          eq(jobRequestsTable.id, pendingRequest.id),
          eq(jobRequestsTable.companyId, companyId),
          eq(jobRequestsTable.status, "pending"),
        ));

      await tx
        .update(jobRequestsTable)
        .set({
          status: "denied",
          decidedAt: decisionTime,
          updatedAt: decisionTime,
        })
        .where(and(
          eq(jobRequestsTable.companyId, companyId),
          eq(jobRequestsTable.jobId, job.id),
          eq(jobRequestsTable.status, "pending"),
          ne(jobRequestsTable.id, pendingRequest.id),
        ));

      return {
        kind: "accepted" as const,
        requestId: pendingRequest.id,
        jobId: pendingRequest.jobId,
        workerId: pendingRequest.workerId,
        decidedAt: decisionTime,
      };
    });

    if (result.kind === "not_found") {
      res.status(404).json({ error: "Job request not found" });
      return;
    }
    if (result.kind === "not_pending") {
      res.status(409).json({ error: "This request has already been decided" });
      return;
    }
    if (result.kind === "inactive_worker") {
      res.status(409).json({ error: "This worker is no longer active" });
      return;
    }
    if (result.kind === "unavailable") {
      res.status(409).json({ error: "This job is no longer open" });
      return;
    }
    res.json(AcceptJobRequestResponse.parse({
      requestId: result.requestId,
      jobId: result.jobId,
      workerId: result.workerId,
      status: "accepted",
      decidedAt: result.decidedAt,
    }));
  } catch (_err: unknown) {
    res.status(500).json({ error: "Failed to accept job request" });
  }
});

router.post("/job-requests/:requestId/deny", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) {
      res.status(403).json({ error: "Admin access required" });
      return;
    }
    const parsed = DenyJobRequestParams.safeParse({
      requestId: paramString(req.params.requestId),
    });
    if (!parsed.success || !Number.isInteger(parsed.data.requestId) || parsed.data.requestId <= 0) {
      res.status(404).json({ error: "Job request not found" });
      return;
    }

    const decisionTime = new Date();
    const [denied] = await db
      .update(jobRequestsTable)
      .set({ status: "denied", decidedAt: decisionTime, updatedAt: decisionTime })
      .where(and(
        eq(jobRequestsTable.id, parsed.data.requestId),
        eq(jobRequestsTable.companyId, companyId),
        eq(jobRequestsTable.status, "pending"),
      ))
      .returning({
        requestId: jobRequestsTable.id,
        jobId: jobRequestsTable.jobId,
        workerId: jobRequestsTable.workerId,
      });

    if (!denied) {
      const [known] = await db
        .select({ id: jobRequestsTable.id })
        .from(jobRequestsTable)
        .where(and(
          eq(jobRequestsTable.id, parsed.data.requestId),
          eq(jobRequestsTable.companyId, companyId),
        ));
      if (!known) {
        res.status(404).json({ error: "Job request not found" });
      } else {
        res.status(409).json({ error: "This request has already been decided" });
      }
      return;
    }

    res.json(DenyJobRequestResponse.parse({
      ...denied,
      status: "denied",
      decidedAt: decisionTime,
    }));
  } catch (_err: unknown) {
    res.status(500).json({ error: "Failed to deny job request" });
  }
});

export default router;