import { describe, it, expect } from "vitest";
import {
  sliceWeekOvertime,
  assembleWorkerRows,
  buildWh347Report,
  type CpTimeEntryLike,
} from "./certifiedPayroll";

// Week of 2026-08-02 (Sunday) → 2026-08-08 (Saturday). Entries use UTC
// instants that fall on the intended Eastern days (11:00Z = 07:00 EDT).
function entry(overrides: Partial<CpTimeEntryLike> & { clockInAt: Date; clockOutAt: Date }): CpTimeEntryLike {
  return {
    workerId: 11,
    jobId: 7,
    breakMinutes: 0,
    breakStartedAt: null,
    workClassification: null,
    ...overrides,
  };
}

// Mon..Fri 9h shifts (07:00–16:00 EDT, no break) = 45h.
function fiveNineHourDays(jobId = 7): CpTimeEntryLike[] {
  const out: CpTimeEntryLike[] = [];
  for (let d = 3; d <= 7; d++) {
    out.push(entry({
      jobId,
      clockInAt: new Date(`2026-08-0${d}T11:00:00Z`),
      clockOutAt: new Date(`2026-08-0${d}T20:00:00Z`),
    }));
  }
  return out;
}

const worker = { id: 11, name: "Sam Mason", hourlyRate: "30.00", defaultWorkClassification: "Bricklayer", ssnLastFour: "1234" };
const rates = [{ name: "Bricklayer", baseWage: 28, fringeRate: 9.5 }];

describe("sliceWeekOvertime", () => {
  it("attributes minutes past 40h chronologically", () => {
    const slices = sliceWeekOvertime(fiveNineHourDays());
    // First four days: all straight (36h). Friday: 4h straight + 5h OT.
    expect(slices.slice(0, 4).every((s) => s.overtimeMinutes === 0)).toBe(true);
    expect(slices[4].straightMinutes).toBe(240);
    expect(slices[4].overtimeMinutes).toBe(300);
  });

  it("splits a single entry straddling the threshold", () => {
    const entries = [
      entry({ clockInAt: new Date("2026-08-03T11:00:00Z"), clockOutAt: new Date("2026-08-05T01:00:00Z") }), // 38h monster (edited entry semantics aside, math only)
      entry({ clockInAt: new Date("2026-08-06T11:00:00Z"), clockOutAt: new Date("2026-08-06T16:00:00Z") }), // 5h
    ];
    const slices = sliceWeekOvertime(entries);
    expect(slices[0].overtimeMinutes).toBe(0);
    expect(slices[1].straightMinutes).toBe(120); // only 2h left under 40
    expect(slices[1].overtimeMinutes).toBe(180);
  });
});

describe("assembleWorkerRows", () => {
  it("builds the daily grid with ST/OT split, project gross, and run deductions", () => {
    const run = { gross: 1425, federalAmount: 142.5, stateAmount: 70.54, socialSecurityAmount: 88.35, medicareAmount: 20.66, net: 1102.95 };
    const { rows, warnings } = assembleWorkerRows({
      worker,
      weekEntries: fiveNineHourDays(),
      projectJobId: 7,
      classificationRates: rates,
      weekApproved: true,
      payrollRun: run,
    });
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.classification).toBe("Bricklayer");
    expect(row.workerIdLast4).toBe("1234");
    // Mon–Thu 9h straight; Fri 4 straight + 5 OT (index 1..5 = Mon..Fri).
    expect(row.dailyStraight).toEqual([0, 9, 9, 9, 9, 4, 0]);
    expect(row.dailyOvertime).toEqual([0, 0, 0, 0, 0, 5, 0]);
    expect(row.straightHours).toBe(40);
    expect(row.overtimeHours).toBe(5);
    expect(row.straightRate).toBe(30);
    expect(row.overtimeRate).toBe(45);
    // 40*30 + 5*45 = 1425.
    expect(row.grossThisProject).toBe(1425);
    expect(row.grossAllProjects).toBe(1425);
    expect(row.deductions?.total).toBe(322.05);
    expect(row.netWages).toBe(1102.95);
    expect(warnings).toEqual([]);
  });

  it("keeps this-project hours separate from all-projects gross when the worker split the week", () => {
    // 24h on project 7 (Mon-Wed 8h: 07:00–15:00 EDT), 21h on job 9 (Thu-Fri
    // 9h + Sat 3h) → 45h total, OT lands on the OTHER project's Saturday.
    const project = [3, 4, 5].map((d) => entry({
      jobId: 7,
      clockInAt: new Date(`2026-08-0${d}T11:00:00Z`),
      clockOutAt: new Date(`2026-08-0${d}T19:00:00Z`),
    }));
    const other = [
      entry({ jobId: 9, clockInAt: new Date("2026-08-06T11:00:00Z"), clockOutAt: new Date("2026-08-06T20:00:00Z") }),
      entry({ jobId: 9, clockInAt: new Date("2026-08-07T11:00:00Z"), clockOutAt: new Date("2026-08-07T20:00:00Z") }),
      entry({ jobId: 9, clockInAt: new Date("2026-08-08T11:00:00Z"), clockOutAt: new Date("2026-08-08T14:00:00Z") }),
    ];
    const { rows } = assembleWorkerRows({
      worker,
      weekEntries: [...project, ...other],
      projectJobId: 7,
      classificationRates: rates,
      weekApproved: true,
      payrollRun: null,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].straightHours).toBe(24);
    expect(rows[0].overtimeHours).toBe(0);
    expect(rows[0].grossThisProject).toBe(720); // 24 * 30
    // No run: fall back to computed weekly gross across ALL projects.
    // 40*30 + 5*45 = 1425.
    expect(rows[0].grossAllProjects).toBe(1425);
    expect(rows[0].deductions?.total).toBe(0);
  });

  it("emits one row per classification and puts weekly amounts only on the first row", () => {
    const entries = fiveNineHourDays();
    entries[4] = { ...entries[4], workClassification: "Laborer" };
    const run = { gross: 1425, federalAmount: 142.5, stateAmount: 70.54, socialSecurityAmount: 88.35, medicareAmount: 20.66, net: 1102.95 };
    const { rows, warnings } = assembleWorkerRows({
      worker,
      weekEntries: entries,
      projectJobId: 7,
      classificationRates: [...rates, { name: "Laborer", baseWage: 22, fringeRate: 5 }],
      weekApproved: true,
      payrollRun: run,
    });
    expect(rows.map((r) => r.classification).sort()).toEqual(["Bricklayer", "Laborer"]);
    expect(warnings).toEqual([]);
    // Weekly gross/deductions/net must appear exactly once across the
    // worker's rows — never duplicated per classification.
    const withAmounts = rows.filter((r) => r.grossAllProjects !== null);
    expect(withAmounts).toHaveLength(1);
    expect(withAmounts[0].grossAllProjects).toBe(1425);
    expect(withAmounts[0].deductions?.total).toBe(322.05);
    expect(withAmounts[0].netWages).toBe(1102.95);
    const continuation = rows.find((r) => r !== withAmounts[0])!;
    expect(continuation.grossAllProjects).toBeNull();
    expect(continuation.deductions).toBeNull();
    expect(continuation.netWages).toBeNull();
    // Per-classification project gross still sums to the full week.
    expect(rows.reduce((s, r) => s + r.grossThisProject, 0)).toBe(1425);
  });

  it("warns when the worker has no identifying number on file", () => {
    const { rows, warnings } = assembleWorkerRows({
      worker: { ...worker, ssnLastFour: null },
      weekEntries: fiveNineHourDays(),
      projectJobId: 7,
      classificationRates: rates,
      weekApproved: true,
      payrollRun: null,
    });
    expect(rows[0].workerIdLast4).toBeNull();
    expect(warnings.map((w) => w.code)).toContain("missing_worker_id");
  });

  it("warns on missing classification, unapproved week, missing run, and sub-prevailing rate", () => {
    const { rows, warnings } = assembleWorkerRows({
      worker: { ...worker, hourlyRate: "20.00", defaultWorkClassification: null },
      weekEntries: fiveNineHourDays(),
      projectJobId: 7,
      classificationRates: rates,
      weekApproved: false,
      payrollRun: null,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].classification).toBeNull();
    const codes = warnings.map((w) => w.code).sort();
    expect(codes).toEqual(["missing_classification", "no_published_payroll_run", "week_not_approved"]);
    // (worker fixture has ssnLastFour set, so no missing_worker_id here)

    const below = assembleWorkerRows({
      worker: { ...worker, hourlyRate: "20.00" }, // prevailing base is 28
      weekEntries: fiveNineHourDays(),
      projectJobId: 7,
      classificationRates: rates,
      weekApproved: true,
      payrollRun: null,
    });
    expect(below.warnings.map((w) => w.code)).toContain("rate_below_prevailing");
  });

  it("warns when the classification has no prevailing rate on this project", () => {
    const { warnings } = assembleWorkerRows({
      worker: { ...worker, defaultWorkClassification: "Cement Mason" },
      weekEntries: fiveNineHourDays(),
      projectJobId: 7,
      classificationRates: rates,
      weekApproved: true,
      payrollRun: null,
    });
    expect(warnings.map((w) => w.code)).toContain("unknown_classification");
  });

  it("returns nothing for a worker with no time on the project", () => {
    const { rows, warnings } = assembleWorkerRows({
      worker,
      weekEntries: fiveNineHourDays(9),
      projectJobId: 7,
      classificationRates: rates,
      weekApproved: false,
      payrollRun: null,
    });
    expect(rows).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe("buildWh347Report", () => {
  it("totals project gross and stamps the week-ending Saturday", () => {
    const a = assembleWorkerRows({
      worker,
      weekEntries: fiveNineHourDays(),
      projectJobId: 7,
      classificationRates: rates,
      weekApproved: true,
      payrollRun: null,
    });
    const b = assembleWorkerRows({
      worker: { id: 12, name: "Alex Field", hourlyRate: "28.00", defaultWorkClassification: "Bricklayer" },
      weekEntries: [entry({
        workerId: 12,
        clockInAt: new Date("2026-08-03T11:00:00Z"),
        clockOutAt: new Date("2026-08-03T19:00:00Z"),
      })],
      projectJobId: 7,
      classificationRates: rates,
      weekApproved: true,
      payrollRun: null,
    });
    const { report } = buildWh347Report("2026-08-02", [a, b]);
    expect(report.weekEnding).toBe("2026-08-08");
    expect(report.rows.map((r) => r.workerName)).toEqual(["Alex Field", "Sam Mason"]);
    // 1425 + 8*28 = 1649.
    expect(report.totalGrossThisProject).toBe(1649);
  });
});
