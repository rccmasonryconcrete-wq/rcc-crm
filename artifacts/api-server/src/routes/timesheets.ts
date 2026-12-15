import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { db, timeEntriesTable, timesheetApprovalsTable, workersTable, jobsTable } from "@workspace/db";
import { eq, and, gte, lt, asc, inArray } from "drizzle-orm";
import { validateBody } from "../lib/validateBody";
import {
  paidMinutes,
  splitOvertime,
  entryFlags,
  weekStartOf,
  weekEndOf,
  isValidWeekStart,
  easternWeekBoundsUtc,
  approvalBlockingFlags,
  isWeekComplete,
} from "../lib/timesheets";

// Admin timesheet review + approval (task #566). Admin-only, mirroring the
// payroll router's gate: worker tokens (including PM/foreman) are rejected.
const router: IRouter = Router();

function isAdmin(req: Request): boolean {
  const id = req.user?.id ?? "";
  return !!req.user && !String(id).startsWith("worker:");
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!isAdmin(req)) {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  next();
}

router.use("/timesheets", requireAdmin);

function parseWeekStart(req: Request, res: Response): string | null {
  const requested = typeof req.query.weekStart === "string" ? req.query.weekStart : "";
  const weekStart = requested || weekStartOf(new Date());
  if (!isValidWeekStart(weekStart)) {
    res.status(400).json({ error: "weekStart must be a Sunday in YYYY-MM-DD format" });
    return null;
  }
  return weekStart;
}

// Per-worker weekly rollup: totals, overtime split, anomaly flag count, and
// approval state for every worker with entries (or every active W2 worker,
// so zero-hour weeks are still visible for review).
router.get("/timesheets", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const weekStart = parseWeekStart(req, res);
    if (!weekStart) return;
    const now = new Date();
    const bounds = easternWeekBoundsUtc(weekStart);

    const workers = await db
      .select({
        id: workersTable.id,
        name: workersTable.name,
        classification: workersTable.classification,
        hourlyRate: workersTable.hourlyRate,
        status: workersTable.status,
      })
      .from(workersTable)
      .where(eq(workersTable.companyId, companyId))
      .orderBy(asc(workersTable.name));

    const entries = await db
      .select()
      .from(timeEntriesTable)
      .where(and(
        eq(timeEntriesTable.companyId, companyId),
        gte(timeEntriesTable.clockInAt, bounds.start),
        lt(timeEntriesTable.clockInAt, bounds.end),
      ));

    const approvals = await db
      .select()
      .from(timesheetApprovalsTable)
      .where(and(
        eq(timesheetApprovalsTable.companyId, companyId),
        eq(timesheetApprovalsTable.weekStart, weekStart),
      ));
    const approvedByWorker = new Map(approvals.map((a) => [a.workerId, a]));

    const byWorker = new Map<number, { totalMinutes: number; entryCount: number; flaggedCount: number }>();
    for (const e of entries) {
      const agg = byWorker.get(e.workerId) ?? { totalMinutes: 0, entryCount: 0, flaggedCount: 0 };
      agg.totalMinutes += paidMinutes(e, now);
      agg.entryCount += 1;
      if (entryFlags(e, now).length > 0) agg.flaggedCount += 1;
      byWorker.set(e.workerId, agg);
    }

    const rows = workers
      // Timesheets are a W2 concept: zero-hour placeholder rows only appear
      // for active W2 workers. A non-W2 worker still shows if they somehow
      // have entries this week (e.g. clocked in before being reclassified)
      // so those hours stay visible for review.
      .filter((w) => byWorker.has(w.id) || (w.status === "active" && w.classification === "w2"))
      .map((w) => {
        const agg = byWorker.get(w.id) ?? { totalMinutes: 0, entryCount: 0, flaggedCount: 0 };
        const approval = approvedByWorker.get(w.id);
        return {
          workerId: w.id,
          workerName: w.name,
          classification: w.classification,
          hourlyRate: w.hourlyRate,
          entryCount: agg.entryCount,
          flaggedCount: agg.flaggedCount,
          totalMinutes: agg.totalMinutes,
          ...splitOvertime(agg.totalMinutes),
          approved: Boolean(approval),
          approvedAt: approval?.approvedAt ?? null,
          approvedBy: approval?.approvedBy ?? null,
        };
      });

    res.json({ weekStart, weekEnd: weekEndOf(weekStart), workers: rows });
  } catch (err) {
    console.error("Timesheets rollup failed:", err);
    res.status(500).json({ error: "Failed to load timesheets" });
  }
});

// One worker's entries for a week, with per-entry flags and job titles.
router.get("/timesheets/entries", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const weekStart = parseWeekStart(req, res);
    if (!weekStart) return;
    const workerId = Number(req.query.workerId);
    if (!Number.isInteger(workerId) || workerId <= 0) {
      return void res.status(400).json({ error: "workerId is required" });
    }
    const now = new Date();
    const bounds = easternWeekBoundsUtc(weekStart);
    const entries = await db
      .select()
      .from(timeEntriesTable)
      .where(and(
        eq(timeEntriesTable.companyId, companyId),
        eq(timeEntriesTable.workerId, workerId),
        gte(timeEntriesTable.clockInAt, bounds.start),
        lt(timeEntriesTable.clockInAt, bounds.end),
      ))
      .orderBy(asc(timeEntriesTable.clockInAt));

    const jobIds = Array.from(new Set(entries.map((e) => e.jobId)));
    const jobTitles = new Map<number, string>();
    if (jobIds.length > 0) {
      const jobs = await db
        .select({ id: jobsTable.id, title: jobsTable.title })
        .from(jobsTable)
        .where(and(eq(jobsTable.companyId, companyId), inArray(jobsTable.id, jobIds)));
      for (const j of jobs) jobTitles.set(j.id, j.title);
    }

    const totalMinutes = entries.reduce((sum, e) => sum + paidMinutes(e, now), 0);
    res.json({
      weekStart,
      weekEnd: weekEndOf(weekStart),
      entries: entries.map((e) => ({
        ...e,
        jobTitle: jobTitles.get(e.jobId) ?? null,
        paidMinutes: paidMinutes(e, now),
        flags: entryFlags(e, now),
      })),
      totalMinutes,
      ...splitOvertime(totalMinutes),
    });
  } catch (err) {
    console.error("Timesheet entries fetch failed:", err);
    res.status(500).json({ error: "Failed to load timesheet entries" });
  }
});

const EntryEditBody = z.object({
  clockInAt: z.string().datetime(),
  clockOutAt: z.string().datetime().nullable(),
  breakMinutes: z.coerce.number().int().min(0).max(24 * 60),
  jobId: z.coerce.number().int().positive().optional(),
  // Per-entry Davis-Bacon work classification override for certified-payroll
  // jobs. Empty string / null clears back to the worker's default.
  workClassification: z.string().max(120).nullish(),
  // Audit note is REQUIRED — every admin correction must say why.
  editNote: z.string().min(1, "An audit note is required when editing an entry"),
});

// Admin correction of a time entry. Rejected while the entry's worker-week
// is approved (unapprove first). Clears the anomaly flag and records the
// audit trail (who / when / why).
router.put("/timesheets/entries/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return void res.status(400).json({ error: "Invalid entry id" });
    const parsed = validateBody(req, res, EntryEditBody);
    if (!parsed) return;

    const [entry] = await db
      .select()
      .from(timeEntriesTable)
      .where(and(eq(timeEntriesTable.id, id), eq(timeEntriesTable.companyId, companyId)));
    if (!entry) return void res.status(404).json({ error: "Entry not found" });

    const clockInAt = new Date(parsed.clockInAt);
    const clockOutAt = parsed.clockOutAt ? new Date(parsed.clockOutAt) : null;
    if (clockOutAt && clockOutAt.getTime() <= clockInAt.getTime()) {
      return void res.status(400).json({ error: "Clock-out must be after clock-in" });
    }

    // Approval locks edits: the week (of the NEW clock-in and of the old
    // one, in case the edit moves the entry across weeks) must be
    // unapproved.
    const affectedWeeks = Array.from(new Set([weekStartOf(entry.clockInAt), weekStartOf(clockInAt)]));
    const approvals = await db
      .select({ weekStart: timesheetApprovalsTable.weekStart })
      .from(timesheetApprovalsTable)
      .where(and(
        eq(timesheetApprovalsTable.companyId, companyId),
        eq(timesheetApprovalsTable.workerId, entry.workerId),
        inArray(timesheetApprovalsTable.weekStart, affectedWeeks),
      ));
    if (approvals.length > 0) {
      return void res.status(409).json({
        error: "This worker's week is approved. Unapprove it before editing entries.",
      });
    }

    if (parsed.jobId !== undefined && parsed.jobId !== entry.jobId) {
      const [job] = await db
        .select({ id: jobsTable.id })
        .from(jobsTable)
        .where(and(eq(jobsTable.id, parsed.jobId), eq(jobsTable.companyId, companyId)));
      if (!job) return void res.status(404).json({ error: "Job not found" });
    }

    const [updated] = await db
      .update(timeEntriesTable)
      .set({
        clockInAt,
        clockOutAt,
        breakMinutes: parsed.breakMinutes,
        ...(parsed.jobId !== undefined ? { jobId: parsed.jobId } : {}),
        ...(parsed.workClassification !== undefined
          ? { workClassification: parsed.workClassification?.trim() || null }
          : {}),
        breakStartedAt: null,
        status: clockOutAt ? "closed" : "open",
        flagReason: null,
        editedBy: req.user?.email ?? String(req.user?.id ?? "admin"),
        editNote: parsed.editNote,
        editedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(timeEntriesTable.id, id), eq(timeEntriesTable.companyId, companyId)))
      .returning();
    res.json({ entry: updated });
  } catch (err) {
    console.error("Timesheet entry edit failed:", err);
    res.status(500).json({ error: "Failed to update entry" });
  }
});

const ApproveBody = z.object({
  workerId: z.coerce.number().int().positive(),
  weekStart: z.string().min(1),
});

// Approve a worker-week. Refuses while the week still has an open or
// flagged entry — those need correction first, otherwise payroll pre-fill
// would ingest known-bad hours.
router.post("/timesheets/approve", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const parsed = validateBody(req, res, ApproveBody);
    if (!parsed) return;
    if (!isValidWeekStart(parsed.weekStart)) {
      return void res.status(400).json({ error: "weekStart must be a Sunday in YYYY-MM-DD format" });
    }
    const bounds = easternWeekBoundsUtc(parsed.weekStart);
    const entries = await db
      .select()
      .from(timeEntriesTable)
      .where(and(
        eq(timeEntriesTable.companyId, companyId),
        eq(timeEntriesTable.workerId, parsed.workerId),
        gte(timeEntriesTable.clockInAt, bounds.start),
        lt(timeEntriesTable.clockInAt, bounds.end),
      ));
    const now = new Date();
    // In-progress (or future) weeks can't be approved: the worker could
    // still clock time after the stamp, and payroll would consume hours
    // nobody reviewed.
    if (!isWeekComplete(parsed.weekStart, now)) {
      return void res.status(409).json({ error: "This week isn't over yet. Approve it after Saturday ends." });
    }
    // Every anomaly flag blocks approval — the UI shows the same flags via
    // entryFlags, and an admin accepts an anomaly by editing the entry with
    // an audit note (which clears the computed flags).
    const blocking = entries.filter((e) => approvalBlockingFlags(e, now).length > 0);
    if (blocking.length > 0) {
      return void res.status(409).json({
        error: "This week has open or flagged entries. Correct them before approving.",
        blockingEntryIds: blocking.map((e) => e.id),
      });
    }
    const [approval] = await db
      .insert(timesheetApprovalsTable)
      .values({
        companyId,
        workerId: parsed.workerId,
        weekStart: parsed.weekStart,
        approvedBy: req.user?.email ?? String(req.user?.id ?? "admin"),
      })
      .onConflictDoNothing()
      .returning();
    if (!approval) {
      return void res.status(409).json({ error: "This week is already approved" });
    }
    res.status(201).json({ approval });
  } catch (err) {
    console.error("Timesheet approve failed:", err);
    res.status(500).json({ error: "Failed to approve timesheet" });
  }
});

// Unapprove a worker-week (unlocks admin edits again).
router.post("/timesheets/unapprove", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const parsed = validateBody(req, res, ApproveBody);
    if (!parsed) return;
    const deleted = await db
      .delete(timesheetApprovalsTable)
      .where(and(
        eq(timesheetApprovalsTable.companyId, companyId),
        eq(timesheetApprovalsTable.workerId, parsed.workerId),
        eq(timesheetApprovalsTable.weekStart, parsed.weekStart),
      ))
      .returning({ id: timesheetApprovalsTable.id });
    if (deleted.length === 0) return void res.status(404).json({ error: "Approval not found" });
    res.json({ ok: true });
  } catch (err) {
    console.error("Timesheet unapprove failed:", err);
    res.status(500).json({ error: "Failed to unapprove timesheet" });
  }
});

export default router;
