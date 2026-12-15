import { db, timeEntriesTable, workersTable, type TimeEntry } from "@workspace/db";
import { eq, and, inArray } from "drizzle-orm";
import { paidMinutes, weekStartOf, OVERTIME_MULTIPLIER, splitOvertime } from "./timesheets";

// Job labor costing from the time clock (task: show clocked hours + cost per
// job). Every time entry records which job the hours were worked on, so we
// can roll clocked minutes up per job and price them at each worker's hourly
// rate. This is an ESTIMATE view — actual money paid lives in payroll_runs —
// so consumers must present it as informational and never add it to expense
// totals (that would double-count against payroll labor rows).
//
// Overtime attribution: OT is a weekly, per-worker property (over 40 hrs
// across ALL jobs in an Eastern week), not a per-job one. Pricing a job's
// hours naively at the base rate would understate cost for OT-heavy weeks,
// while running splitOvertime on just the job's minutes would overstate it.
// Instead, each worker-week's overtime premium (0.5× base on the OT minutes)
// is prorated onto this job by the share of that week's minutes worked here.
//
// Workers with no hourly rate (typically 1099 crews paid per job) still show
// their hours; their cost is null and the totals carry a costIncomplete flag.

export interface JobLaborWorker {
  workerId: number;
  workerName: string;
  classification: string | null;
  hourlyRate: string | null;
  totalMinutes: number;
  totalHours: number;
  regularHours: number;
  overtimeHours: number;
  // Estimated dollars for this worker's clocked time (null when no rate).
  cost: number | null;
}

export interface JobLaborSummary {
  totalMinutes: number;
  totalHours: number;
  // Sum of the per-worker costs that could be priced. Null when NO worker
  // could be priced (so a UI can show "—" instead of a misleading $0).
  totalCost: number | null;
  // True when at least one worker with clocked hours has no hourly rate,
  // i.e. totalCost is a lower bound.
  costIncomplete: boolean;
  workers: JobLaborWorker[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;

// Compute the clocked-hours labor summary for one job (jobId set) or for the
// whole company (jobId omitted — used by the bookkeeping rollup).
export async function computeClockedLabor(
  companyId: number,
  jobId?: number,
  now = new Date(),
): Promise<JobLaborSummary> {
  const scopeConditions = [eq(timeEntriesTable.companyId, companyId)];
  if (jobId !== undefined) scopeConditions.push(eq(timeEntriesTable.jobId, jobId));

  const jobEntries: TimeEntry[] = await db
    .select()
    .from(timeEntriesTable)
    .where(and(...scopeConditions));

  if (jobEntries.length === 0) {
    return { totalMinutes: 0, totalHours: 0, totalCost: null, costIncomplete: false, workers: [] };
  }

  const workerIds = Array.from(new Set(jobEntries.map((e) => e.workerId)));

  // For OT proration we need each involved worker's FULL week (all jobs),
  // not just this job's entries. Company-wide calls already have everything.
  let allEntries: TimeEntry[] = jobEntries;
  if (jobId !== undefined) {
    allEntries = await db
      .select()
      .from(timeEntriesTable)
      .where(and(eq(timeEntriesTable.companyId, companyId), inArray(timeEntriesTable.workerId, workerIds)));
  }

  const workers = await db
    .select({
      id: workersTable.id,
      name: workersTable.name,
      classification: workersTable.classification,
      hourlyRate: workersTable.hourlyRate,
    })
    .from(workersTable)
    .where(and(eq(workersTable.companyId, companyId), inArray(workersTable.id, workerIds)));
  const workerById = new Map(workers.map((w) => [w.id, w]));

  // Minutes on THIS job per worker-week, and total minutes (all jobs) per
  // worker-week, keyed "workerId|weekStart".
  const weekKey = (workerId: number, clockInAt: Date) => `${workerId}|${weekStartOf(clockInAt)}`;
  const jobWeekMinutes = new Map<string, number>();
  for (const e of jobEntries) {
    const k = weekKey(e.workerId, e.clockInAt);
    jobWeekMinutes.set(k, (jobWeekMinutes.get(k) ?? 0) + paidMinutes(e, now));
  }
  const totalWeekMinutes = new Map<string, number>();
  for (const e of allEntries) {
    const k = weekKey(e.workerId, e.clockInAt);
    if (jobId !== undefined && !jobWeekMinutes.has(k)) continue; // week irrelevant to this job
    totalWeekMinutes.set(k, (totalWeekMinutes.get(k) ?? 0) + paidMinutes(e, now));
  }

  const perWorker = new Map<number, { minutes: number; otMinutes: number; cost: number }>();
  for (const [key, jobMins] of jobWeekMinutes) {
    const workerId = Number(key.split("|")[0]);
    const weekTotal = totalWeekMinutes.get(key) ?? jobMins;
    const { overtimeHours } = splitOvertime(weekTotal);
    const otMinutesWeek = overtimeHours * 60;
    const share = weekTotal > 0 ? jobMins / weekTotal : 0;

    const agg = perWorker.get(workerId) ?? { minutes: 0, otMinutes: 0, cost: 0 };
    agg.minutes += jobMins;
    agg.otMinutes += otMinutesWeek * share;

    const rate = Number(workerById.get(workerId)?.hourlyRate ?? 0);
    if (rate > 0) {
      // Base pay for this job's minutes + this job's prorated share of the
      // week's overtime premium (the extra 0.5× on OT minutes).
      agg.cost += (jobMins / 60) * rate + (otMinutesWeek / 60) * rate * (OVERTIME_MULTIPLIER - 1) * share;
    }
    perWorker.set(workerId, agg);
  }

  const workerRows: JobLaborWorker[] = Array.from(perWorker.entries())
    .map(([workerId, agg]) => {
      const w = workerById.get(workerId);
      const rate = Number(w?.hourlyRate ?? 0);
      const overtimeHours = r2(agg.otMinutes / 60);
      return {
        workerId,
        workerName: w?.name ?? `Worker #${workerId}`,
        classification: w?.classification ?? null,
        hourlyRate: w?.hourlyRate ?? null,
        totalMinutes: agg.minutes,
        totalHours: r2(agg.minutes / 60),
        regularHours: r2(Math.max(0, agg.minutes / 60 - overtimeHours)),
        overtimeHours,
        cost: rate > 0 ? r2(agg.cost) : null,
      };
    })
    .sort((a, b) => b.totalMinutes - a.totalMinutes || a.workerName.localeCompare(b.workerName));

  const totalMinutes = workerRows.reduce((s, w) => s + w.totalMinutes, 0);
  const priced = workerRows.filter((w) => w.cost !== null);
  return {
    totalMinutes,
    totalHours: r2(totalMinutes / 60),
    totalCost: priced.length > 0 ? r2(priced.reduce((s, w) => s + (w.cost ?? 0), 0)) : null,
    costIncomplete: workerRows.some((w) => w.cost === null),
    workers: workerRows,
  };
}
