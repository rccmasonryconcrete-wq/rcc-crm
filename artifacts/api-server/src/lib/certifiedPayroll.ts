import {
  paidMinutes,
  splitOvertime,
  weeklyGross,
  weekEndOf,
  easternDateOf,
  OVERTIME_WEEKLY_MINUTES,
  OVERTIME_MULTIPLIER,
} from "./timesheets";

// WH-347 certified payroll assembly (Davis-Bacon). Pure functions — the
// route feeds them rows from the DB and persists/renders the result, so all
// of the math here is unit-testable without a database.
//
// Key semantics:
// - The work week is the same Eastern Sunday→Saturday FLSA week the
//   timesheet module uses. WH-347's "week ending" is the Saturday.
// - Overtime is WEEKLY (over 40h across ALL projects), attributed
//   chronologically: the first 40 paid hours of the week are straight time,
//   everything after is overtime. That means a worker's OT can land on this
//   project even if this project alone is under 40h — matching how the pay
//   actually accrues.
// - "Gross earned this project" is computed from the worker's base hourly
//   rate (ST) and 1.5x (OT). "Gross all projects" + itemized deductions come
//   from the worker's published payroll run covering the week; when no run
//   exists we fall back to the computed weekly gross and zero deductions,
//   and surface a warning.

export interface CpTimeEntryLike {
  workerId: number;
  jobId: number;
  clockInAt: Date;
  clockOutAt: Date | null;
  breakMinutes: number;
  breakStartedAt: Date | null;
  workClassification: string | null;
}

export interface CpWorkerLike {
  id: number;
  name: string;
  hourlyRate: string | null;
  defaultWorkClassification: string | null;
  // Last four SSN digits (or approved equivalent) — the WH-347 "individual
  // identifying number". Rendered as XXX-XX-1234; never the full SSN.
  ssnLastFour?: string | null;
}

export interface CpClassificationRate {
  name: string;
  baseWage: number;
  fringeRate: number;
}

export interface CpDeductions {
  federal: number;
  state: number;
  socialSecurity: number;
  medicare: number;
  other: number;
  total: number;
}

export interface Wh347Row {
  workerId: number;
  workerName: string;
  // Individual identifying number rendered under the name (e.g.
  // "XXX-XX-1234"); null when the worker has no last-four on file.
  workerIdLast4: string | null;
  classification: string | null;
  // Day-by-day hours, index 0 = Sunday … 6 = Saturday (the WH-347 grid).
  dailyStraight: number[];
  dailyOvertime: number[];
  straightHours: number;
  overtimeHours: number;
  totalHours: number;
  // Rate of pay actually used for this project's gross.
  straightRate: number;
  overtimeRate: number;
  prevailingBaseWage: number | null;
  prevailingFringeRate: number | null;
  grossThisProject: number;
  // Weekly per-WORKER amounts. When a worker spans multiple classification
  // rows these appear ONLY on their first row (null on continuation rows)
  // so the form never double-counts gross/deductions/net.
  grossAllProjects: number | null;
  deductions: CpDeductions | null;
  netWages: number | null;
}

export type Wh347WarningCode =
  | "missing_classification"
  | "unknown_classification"
  | "week_not_approved"
  | "rate_below_prevailing"
  | "no_published_payroll_run"
  | "missing_worker_id";

export interface Wh347Warning {
  code: Wh347WarningCode;
  workerId: number;
  workerName: string;
  detail?: string;
}

export interface Wh347Report {
  weekStart: string;
  weekEnding: string;
  rows: Wh347Row[];
  totalGrossThisProject: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

// Day-of-week bucket (0=Sun..6=Sat) of an instant, in Eastern local time.
function easternDayIndex(d: Date): number {
  const dateStr = easternDateOf(d);
  return new Date(`${dateStr}T12:00:00Z`).getUTCDay();
}

interface EntrySlice {
  entry: CpTimeEntryLike;
  dayIndex: number;
  straightMinutes: number;
  overtimeMinutes: number;
}

// Walk the worker's week (ALL projects) chronologically and split each
// entry's paid minutes into straight vs overtime against the cumulative
// 40-hour threshold.
export function sliceWeekOvertime(entries: CpTimeEntryLike[], now = new Date()): EntrySlice[] {
  const sorted = [...entries].sort((a, b) => a.clockInAt.getTime() - b.clockInAt.getTime());
  const slices: EntrySlice[] = [];
  let cumulative = 0;
  for (const entry of sorted) {
    const mins = paidMinutes(entry, now);
    const straight = Math.max(0, Math.min(mins, OVERTIME_WEEKLY_MINUTES - cumulative));
    const overtime = mins - straight;
    cumulative += mins;
    slices.push({ entry, dayIndex: easternDayIndex(entry.clockInAt), straightMinutes: straight, overtimeMinutes: overtime });
  }
  return slices;
}

export interface AssembleWorkerInput {
  worker: CpWorkerLike;
  // ALL of the worker's entries in the week (every project).
  weekEntries: CpTimeEntryLike[];
  projectJobId: number;
  classificationRates: CpClassificationRate[];
  weekApproved: boolean;
  // The worker's published payroll run covering this week, if any.
  payrollRun: {
    gross: number;
    federalAmount: number;
    stateAmount: number;
    socialSecurityAmount: number;
    medicareAmount: number;
    net: number;
  } | null;
  now?: Date;
}

// Assemble one worker's WH-347 rows (one per classification they worked
// under on this project this week) plus their warnings.
export function assembleWorkerRows(input: AssembleWorkerInput): { rows: Wh347Row[]; warnings: Wh347Warning[] } {
  const { worker, weekEntries, projectJobId, classificationRates, weekApproved, payrollRun } = input;
  const now = input.now ?? new Date();
  const warnings: Wh347Warning[] = [];
  const rate = Number(worker.hourlyRate ?? 0);
  const rateByName = new Map(classificationRates.map((c) => [c.name.trim().toLowerCase(), c]));

  const slices = sliceWeekOvertime(weekEntries, now);
  const allMinutes = weekEntries.reduce((sum, e) => sum + paidMinutes(e, now), 0);
  const allSplit = splitOvertime(allMinutes);

  // Group this project's slices by effective classification.
  const groups = new Map<string, { classification: string | null; st: number[]; ot: number[] }>();
  for (const s of slices) {
    if (s.entry.jobId !== projectJobId) continue;
    const cls = (s.entry.workClassification ?? worker.defaultWorkClassification)?.trim() || null;
    const key = cls ? cls.toLowerCase() : "";
    const group = groups.get(key) ?? { classification: cls, st: new Array(7).fill(0), ot: new Array(7).fill(0) };
    group.st[s.dayIndex] += s.straightMinutes;
    group.ot[s.dayIndex] += s.overtimeMinutes;
    groups.set(key, group);
  }
  if (groups.size === 0) return { rows: [], warnings: [] };

  if (!weekApproved) {
    warnings.push({ code: "week_not_approved", workerId: worker.id, workerName: worker.name });
  }
  if (!payrollRun) {
    warnings.push({ code: "no_published_payroll_run", workerId: worker.id, workerName: worker.name });
  }
  const idLast4 = worker.ssnLastFour?.trim() || null;
  if (!idLast4) {
    warnings.push({ code: "missing_worker_id", workerId: worker.id, workerName: worker.name });
  }

  const rows: Wh347Row[] = [];
  let isFirstRow = true;
  for (const group of groups.values()) {
    const cls = group.classification;
    let prevailing: CpClassificationRate | null = null;
    if (!cls) {
      warnings.push({ code: "missing_classification", workerId: worker.id, workerName: worker.name });
    } else {
      prevailing = rateByName.get(cls.toLowerCase()) ?? null;
      if (!prevailing) {
        warnings.push({ code: "unknown_classification", workerId: worker.id, workerName: worker.name, detail: cls });
      } else if (rate > 0 && rate < prevailing.baseWage) {
        warnings.push({
          code: "rate_below_prevailing",
          workerId: worker.id,
          workerName: worker.name,
          detail: `${cls}: paid ${rate.toFixed(2)} < prevailing ${prevailing.baseWage.toFixed(2)}`,
        });
      }
    }

    const dailyStraight = group.st.map((m) => r2(m / 60));
    const dailyOvertime = group.ot.map((m) => r2(m / 60));
    const straightHours = r2(group.st.reduce((a, b) => a + b, 0) / 60);
    const overtimeHours = r2(group.ot.reduce((a, b) => a + b, 0) / 60);
    const grossThisProject = r2(straightHours * rate + overtimeHours * rate * OVERTIME_MULTIPLIER);
    const grossAllProjects = payrollRun ? r2(payrollRun.gross) : weeklyGross(allSplit.regularHours, allSplit.overtimeHours, rate);
    const deductions: CpDeductions = payrollRun
      ? {
          federal: r2(payrollRun.federalAmount),
          state: r2(payrollRun.stateAmount),
          socialSecurity: r2(payrollRun.socialSecurityAmount),
          medicare: r2(payrollRun.medicareAmount),
          other: 0,
          total: r2(payrollRun.federalAmount + payrollRun.stateAmount + payrollRun.socialSecurityAmount + payrollRun.medicareAmount),
        }
      : { federal: 0, state: 0, socialSecurity: 0, medicare: 0, other: 0, total: 0 };

    rows.push({
      workerId: worker.id,
      workerName: worker.name,
      workerIdLast4: idLast4,
      classification: cls,
      dailyStraight,
      dailyOvertime,
      straightHours,
      overtimeHours,
      totalHours: r2(straightHours + overtimeHours),
      straightRate: r2(rate),
      overtimeRate: r2(rate * OVERTIME_MULTIPLIER),
      prevailingBaseWage: prevailing ? r2(prevailing.baseWage) : null,
      prevailingFringeRate: prevailing ? r2(prevailing.fringeRate) : null,
      grossThisProject,
      // Weekly per-worker amounts appear only on the FIRST classification
      // row so multi-classification workers are never double-counted.
      grossAllProjects: isFirstRow ? grossAllProjects : null,
      deductions: isFirstRow ? deductions : null,
      netWages: isFirstRow ? (payrollRun ? r2(payrollRun.net) : r2(grossAllProjects)) : null,
    });
    isFirstRow = false;
  }

  return { rows, warnings };
}

export function buildWh347Report(weekStart: string, perWorker: { rows: Wh347Row[]; warnings: Wh347Warning[] }[]): {
  report: Wh347Report;
  warnings: Wh347Warning[];
} {
  const rows = perWorker.flatMap((w) => w.rows).sort((a, b) => a.workerName.localeCompare(b.workerName));
  const warnings = perWorker.flatMap((w) => w.warnings);
  return {
    report: {
      weekStart,
      weekEnding: weekEndOf(weekStart),
      rows,
      totalGrossThisProject: r2(rows.reduce((sum, row) => sum + row.grossThisProject, 0)),
    },
    warnings,
  };
}
