import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import {
  supersedeCompetingLeadsOnInsert,
  deduplicateLeads,
  findDuplicateExpenseCandidates,
  expenseDescriptionSimilarity,
  normalizeVendor,
  scoreLikelyDuplicateExpense,
} from "./dedup";
import { leadsTable, notificationsTable, type Lead } from "@workspace/db";
import {
  queueDbResults,
  queueDbError,
  resetDbQueue,
  dbOperations,
} from "../test/dbMock";

const COMPANY_ID = 42;

function makeLead(overrides: Partial<Lead> = {}): Lead {
  return {
    id: 1,
    companyId: COMPANY_ID,
    firstName: "Jane",
    lastName: "Doe",
    company: null,
    email: "jane@example.com",
    phone: "555-1234",
    rccNumber: null,
    address: null,
    source: null,
    stage: "new",
    notes: null,
    projectType: null,
    estimatedValue: null,
    projectedStartDate: null,
    convertedToClientId: 99,
    assignedWorkerId: null,
    autoRemoveAt: new Date("2026-06-01T00:00:00.000Z"),
    lastReminderSentAt: null,
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-01T00:00:00.000Z"),
    supersededByLeadId: null,
    supersededAt: null,
    ...overrides,
  } as Lead;
}

describe("supersedeCompetingLeadsOnInsert — lead_superseded notification", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("inserts a lead_superseded notification per archived lead, linked to the winner", async () => {
    // The newer "scheduled" lead beats the older "new" lead under the
    // SUPERSEDE_STAGE_WEIGHT rule (scheduled > new).
    const winner = makeLead({
      id: 200,
      stage: "scheduled",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
    });
    const loser = makeLead({
      id: 100,
      stage: "new",
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
      supersededByLeadId: null,
    });

    queueDbResults(
      // 1. SELECT competitors → returns the older "new" lead
      [loser],
      // 2. UPDATE leads SET supersededByLeadId = winner.id
      [],
      // 3. INSERT notifications — return value is ignored by the helper
      [],
    );

    // The dbMock's `tx` is exposed through db.transaction; since this
    // helper accepts a DbOrTx, calling it with the mock `db` directly
    // exercises the same code path. Both `db.*` and `tx.*` flow through
    // the same queue.
    const { db: mockDb } = await import("@workspace/db");
    const count = await supersedeCompetingLeadsOnInsert(mockDb, COMPANY_ID, winner);

    expect(count).toBe(1);

    // The notification INSERT happened against the right table.
    const notifInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    expect(notifInserts).toHaveLength(1);

    // And the leads UPDATE (the supersede mark) happened first.
    const leadsUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === leadsTable,
    );
    expect(leadsUpdates).toHaveLength(1);
  });

  it("an rtp lead beats a fresh 'new' duplicate — the incoming lead is superseded, not the rtp one", async () => {
    // Regression: "rtp" was once missing from SUPERSEDE_STAGE_WEIGHT, so a
    // signed ready-to-proceed lead scored 0 and lost to ANY duplicate —
    // a customer re-submit silently kicked the signed job out of the RTP
    // pipeline and dropped a fresh copy into New Leads.
    const incomingNew = makeLead({
      id: 300,
      stage: "new",
      createdAt: new Date("2026-08-05T00:00:00.000Z"),
    });
    const existingRtp = makeLead({
      id: 100,
      stage: "rtp",
      createdAt: new Date("2026-07-01T00:00:00.000Z"),
    });

    queueDbResults(
      // 1. SELECT competitors → the existing rtp lead
      [existingRtp],
      // 2. UPDATE leads (the INCOMING lead gets the supersede marker)
      [],
      // 3. INSERT notifications
      [],
    );

    const { db: mockDb } = await import("@workspace/db");
    const count = await supersedeCompetingLeadsOnInsert(mockDb, COMPANY_ID, incomingNew);

    expect(count).toBe(1);
    const leadsUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === leadsTable,
    );
    expect(leadsUpdates).toHaveLength(1);
    // The supersede marker points the loser at the rtp winner (id 100).
    const setArg = leadsUpdates[0].setArgs?.[0] as Record<string, unknown>;
    expect(setArg.supersededByLeadId).toBe(100);
  });

  it("does not insert any notification when there are no competitors", async () => {
    const newLead = makeLead({ id: 200, stage: "new" });

    queueDbResults(
      // 1. SELECT competitors → none
      [],
    );

    const { db: mockDb } = await import("@workspace/db");
    const count = await supersedeCompetingLeadsOnInsert(mockDb, COMPANY_ID, newLead);

    expect(count).toBe(0);

    const notifInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    expect(notifInserts).toHaveLength(0);
  });

  it("does not insert any notification when the competing lead is already correctly marked superseded", async () => {
    // Idempotent supersede call (e.g. PUT /leads/:id rerunning the
    // pass): the loser is already pointed at the winner so no UPDATE
    // happens — and therefore no notification should fire either,
    // otherwise users would get re-pinged for the same auto-archive.
    const winner = makeLead({
      id: 200,
      stage: "scheduled",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
    });
    const alreadyMarkedLoser = makeLead({
      id: 100,
      stage: "new",
      supersededByLeadId: 200,
    });

    queueDbResults(
      // 1. SELECT competitors → returns the already-marked loser
      [alreadyMarkedLoser],
    );

    const { db: mockDb } = await import("@workspace/db");
    const count = await supersedeCompetingLeadsOnInsert(mockDb, COMPANY_ID, winner);

    expect(count).toBe(0);

    const notifInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    expect(notifInserts).toHaveLength(0);

    const leadsUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === leadsTable,
    );
    expect(leadsUpdates).toHaveLength(0);
  });

  it("treats a notification-insert failure as best-effort: supersede still commits and the surrounding tx keeps going", async () => {
    // Notifications are written through `tx.transaction(sp => ...)` so
    // a real Postgres failure rolls back the SAVEPOINT (not the outer
    // transaction). This test models that by queueing a rejection
    // exactly where the savepoint's INSERT runs and asserting that:
    //   - the supersede UPDATE still happened (and the helper still
    //     reports the archived count),
    //   - control returns to the caller cleanly so the lead-write
    //     transaction can keep going,
    //   - the failure was logged.
    const winner = makeLead({
      id: 200,
      stage: "scheduled",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
    });
    const loser = makeLead({ id: 100, stage: "new" });

    queueDbResults(
      // 1. SELECT competitors
      [loser],
      // 2. UPDATE leads SET supersededByLeadId = winner.id
      [],
    );
    // 3. INSERT notifications inside the savepoint → REJECTED
    queueDbError(new Error("simulated notification insert failure"));

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { db: mockDb } = await import("@workspace/db");
    const count = await supersedeCompetingLeadsOnInsert(mockDb, COMPANY_ID, winner);

    // The archive itself succeeded — the helper must report the count.
    expect(count).toBe(1);

    // The supersede UPDATE happened before the failed notification.
    const leadsUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === leadsTable,
    );
    expect(leadsUpdates).toHaveLength(1);

    // The notification INSERT was attempted (and rolled back inside
    // the savepoint, hence the swallowed log line).
    const notifInserts = dbOperations.filter(
      (op) => op.method === "insert" && op.table === notificationsTable,
    );
    expect(notifInserts).toHaveLength(1);
    expect(errSpy).toHaveBeenCalledWith(
      "[Dedup] Failed to create lead_superseded notification:",
      expect.any(Error),
    );

    errSpy.mockRestore();
  });
});

describe("deduplicateLeads — destructive hard-dedup keep-winner ranking", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("keeps the rtp lead and deletes the fresh 'new' duplicate", async () => {
    // Regression: "rtp" was once missing from the hard-dedup stageWeight
    // map, so a signed ready-to-proceed lead scored 0 and was DELETED in
    // favor of a fresh duplicate "new" lead (this pass removes losers
    // outright — worse than the supersede marker).
    const rtpLead = makeLead({
      id: 100,
      stage: "rtp",
      rccNumber: "4674",
      createdAt: new Date("2026-07-01T00:00:00.000Z"),
    });
    const newDuplicate = makeLead({
      id: 300,
      stage: "new",
      rccNumber: "4674",
      createdAt: new Date("2026-08-05T00:00:00.000Z"),
    });

    queueDbResults(
      // 1. SELECT all leads for the company
      [rtpLead, newDuplicate],
      // 2-5. tx UPDATEs re-pointing attachments/contracts/tokens/notifications
      [],
      [],
      [],
      [],
      // 6. tx DELETE of the losing duplicate
      [],
    );

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const merged = await deduplicateLeads(COMPANY_ID);
    expect(merged).toBe(1);

    // The survivor must be the rtp lead (id 100) — the log line names the
    // kept lead and its stage.
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining("kept lead 100"),
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining("stage=rtp"),
    );
    logSpy.mockRestore();

    // Exactly one DELETE ran, against the leads table.
    const deletes = dbOperations.filter(
      (op) => op.method === "delete" && op.table === leadsTable,
    );
    expect(deletes).toHaveLength(1);
  });
});

describe("expenseDescriptionSimilarity / normalizeVendor", () => {
  it("normalizes case, punctuation, and store numbers to a canonical form", () => {
    expect(normalizeVendor("Home Depot #234")).toBe("home depot 234");
    expect(normalizeVendor("  HOME   depot ")).toBe("home depot");
    expect(normalizeVendor("Lowe's")).toBe("lowe s");
  });

  it("scores identical strings 1.0", () => {
    expect(expenseDescriptionSimilarity("Home Depot", "home depot")).toBe(1);
  });

  it("scores containment high (store-number variant vs plain name)", () => {
    expect(expenseDescriptionSimilarity("Home Depot #234", "Home Depot")).toBe(0.9);
  });

  it("treats containment as a high match", () => {
    // "home depot" is a substring of "the home depot store".
    expect(expenseDescriptionSimilarity("Home Depot", "The Home Depot Store")).toBe(0.9);
  });

  it("uses token overlap when neither string contains the other", () => {
    // {home, depot, store} vs {the, home, depot} -> 2 / 4 = 0.5
    expect(expenseDescriptionSimilarity("Home Depot Store", "The Home Depot")).toBeCloseTo(0.5, 5);
  });

  it("scores unrelated vendors 0", () => {
    expect(expenseDescriptionSimilarity("Home Depot", "Quikrete Supply")).toBe(0);
  });

  it("returns 0 when either side is empty", () => {
    expect(expenseDescriptionSimilarity("", "Home Depot")).toBe(0);
    expect(expenseDescriptionSimilarity("Home Depot", "")).toBe(0);
  });
});

describe("scoreLikelyDuplicateExpense", () => {
  const scanned = { date: "2026-06-01", amount: 125.5, category: "materials", description: "Home Depot" };

  it("flags a same-vendor, same-date, same-category row", () => {
    const score = scoreLikelyDuplicateExpense(
      { date: "2026-06-01", amount: "125.50", category: "materials", description: "Home Depot #234" },
      scanned,
    );
    expect(score).not.toBeNull();
    expect(score!).toBeGreaterThan(0);
  });

  it("keeps a same-category row even when the vendor text differs", () => {
    const score = scoreLikelyDuplicateExpense(
      { date: "2026-06-02", amount: "125.50", category: "materials", description: "Totally Different Vendor" },
      scanned,
    );
    expect(score).not.toBeNull();
  });

  it("rejects a row with a different vendor AND different category", () => {
    const score = scoreLikelyDuplicateExpense(
      { date: "2026-06-01", amount: "125.50", category: "overhead", description: "Totally Different Vendor" },
      scanned,
    );
    expect(score).toBeNull();
  });

  it("ranks an exact-date match above a near-miss date for the same vendor", () => {
    const exact = scoreLikelyDuplicateExpense(
      { date: "2026-06-01", amount: "125.50", category: "materials", description: "Home Depot" },
      scanned,
    );
    const nearMiss = scoreLikelyDuplicateExpense(
      { date: "2026-06-03", amount: "125.50", category: "materials", description: "Home Depot" },
      scanned,
    );
    expect(exact).not.toBeNull();
    expect(nearMiss).not.toBeNull();
    expect(exact!).toBeGreaterThan(nearMiss!);
  });

  it("ranks an exact-amount match above a near-amount match for the same vendor", () => {
    // Same vendor/date/category — the only difference is that one row's
    // amount matches to the cent and the other is a few cents off. The
    // exact-amount row must score higher, mirroring the exact-date bonus.
    const exact = scoreLikelyDuplicateExpense(
      { date: "2026-06-01", amount: "125.50", category: "materials", description: "Home Depot" },
      scanned,
    );
    const nearAmount = scoreLikelyDuplicateExpense(
      { date: "2026-06-01", amount: "125.37", category: "materials", description: "Home Depot" },
      scanned,
    );
    expect(exact).not.toBeNull();
    expect(nearAmount).not.toBeNull();
    expect(exact!).toBeGreaterThan(nearAmount!);
  });
});

describe("findDuplicateExpenseCandidates", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("returns candidates that pass the vendor/category gate, sorted by score", async () => {
    // The SQL pre-filter (company + exact amount + date window) is mocked, so
    // we queue the rows it would return and assert the JS scoring/filtering.
    queueDbResults([
      { id: 1, jobId: 10, jobTitle: "Smith Patio", date: "2026-06-01", amount: "125.50", category: "materials", description: "Home Depot #234" },
      { id: 2, jobId: 11, jobTitle: "Jones Wall", date: "2026-06-02", amount: "125.50", category: "materials", description: "Home Depot" },
      { id: 3, jobId: 12, jobTitle: "Other Job", date: "2026-06-01", amount: "125.50", category: "overhead", description: "Fuel Stop" },
    ]);

    const candidates = await findDuplicateExpenseCandidates(
      COMPANY_ID,
      125.5,
      "2026-06-01",
      "materials",
      "Home Depot",
    );

    // Row 3 (different vendor + different category) is filtered out; the two
    // Home Depot rows survive. Exact-date row 1 outranks near-miss row 2.
    expect(candidates.map((c) => c.id)).toEqual([1, 2]);
    expect(candidates[0].jobTitle).toBe("Smith Patio");
    expect(candidates[0].score).toBeGreaterThanOrEqual(candidates[1].score);
  });

  it("returns [] when no pre-filtered rows exist (no amount/date match)", async () => {
    queueDbResults([]);
    const candidates = await findDuplicateExpenseCandidates(
      COMPANY_ID,
      99.99,
      "2026-06-01",
      "materials",
      "Home Depot",
    );
    expect(candidates).toEqual([]);
  });

  it("surfaces a near-amount duplicate (a few cents off from tax/tip/OCR drift)", async () => {
    // The pre-filter now accepts amounts within a small tolerance, so a
    // receipt logged at 125.63 must still surface when re-scanned at 125.50.
    queueDbResults([
      { id: 4, jobId: 20, jobTitle: "Near Match Job", date: "2026-06-01", amount: "125.63", category: "materials", description: "Home Depot" },
    ]);
    const candidates = await findDuplicateExpenseCandidates(
      COMPANY_ID,
      125.5,
      "2026-06-01",
      "materials",
      "Home Depot",
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0].id).toBe(4);
  });

  it("ranks an exact-amount candidate above a near-amount one", async () => {
    // Both rows are the same vendor/date/category; only the amount differs.
    // The exact-amount row must sort ahead of the near-amount row.
    queueDbResults([
      { id: 5, jobId: 21, jobTitle: "Near", date: "2026-06-01", amount: "125.63", category: "materials", description: "Home Depot" },
      { id: 6, jobId: 22, jobTitle: "Exact", date: "2026-06-01", amount: "125.50", category: "materials", description: "Home Depot" },
    ]);
    const candidates = await findDuplicateExpenseCandidates(
      COMPANY_ID,
      125.5,
      "2026-06-01",
      "materials",
      "Home Depot",
    );
    expect(candidates.map((c) => c.id)).toEqual([6, 5]);
    expect(candidates[0].score).toBeGreaterThan(candidates[1].score);
  });

  it("surfaces a cross-job duplicate (same purchase logged on another job)", async () => {
    queueDbResults([
      { id: 7, jobId: 55, jobTitle: "A Different Job", date: "2026-06-01", amount: "80.00", category: "materials", description: "Quikrete Supply" },
    ]);
    const candidates = await findDuplicateExpenseCandidates(
      COMPANY_ID,
      80,
      "2026-06-01",
      "materials",
      "Quikrete Supply Co",
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0].jobId).toBe(55);
  });

  it("short-circuits to [] on invalid amount or empty date without querying", async () => {
    expect(await findDuplicateExpenseCandidates(COMPANY_ID, Number.NaN, "2026-06-01", "materials", "x")).toEqual([]);
    expect(await findDuplicateExpenseCandidates(COMPANY_ID, 10, "  ", "materials", "x")).toEqual([]);
    // No db.select should have run for either guarded call.
    expect(dbOperations.filter((op) => op.method === "select")).toHaveLength(0);
  });

  it("respects the limit option", async () => {
    queueDbResults([
      { id: 1, jobId: 1, jobTitle: "J1", date: "2026-06-01", amount: "50.00", category: "materials", description: "Home Depot" },
      { id: 2, jobId: 2, jobTitle: "J2", date: "2026-06-01", amount: "50.00", category: "materials", description: "Home Depot" },
      { id: 3, jobId: 3, jobTitle: "J3", date: "2026-06-01", amount: "50.00", category: "materials", description: "Home Depot" },
    ]);
    const candidates = await findDuplicateExpenseCandidates(
      COMPANY_ID,
      50,
      "2026-06-01",
      "materials",
      "Home Depot",
      { limit: 2 },
    );
    expect(candidates).toHaveLength(2);
  });
});
